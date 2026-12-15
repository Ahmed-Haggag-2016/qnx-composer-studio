// SPDX-License-Identifier: Apache-2.0
// qcs_monitor: reads every component's /qcs_<name> statistics and serves them as
// JSON on TCP 8090 for the Composer Studio dashboard; writes live tuning back.
//
//   get      -> {"now":..., "system":{...}, "components":[{...}, ...]}
//               system: per-CPU load (from procnto's idle threads), RAM, process
//               and thread counts. Per component: its threads straight from the
//               kernel (DCMD_PROC_TIDSTATUS): priority, state, CPU, CPU time,
//               what it's blocked on.
//   tune <name> <prio> <policy> <runmask> <period_us> <work_us> <deadline_us> <reply_work_us>
//               <load_prio> <load_duty_pct>
//            -> "ok <gen>": writes the settings into /qcs_<name> and wakes the component
//               with a kPulseTune pulse; its generated apply_tune() makes the QNX calls
//               and reports back (tune_gen, tune_err in "get").
//   scan     -> every process on the target (not just the Studio's), for "Import from QNX":
//               threads with priority, policy, runmask and CPU share (sampled over 1 s),
//               channels, timers, connections, and which process owns each /dev/name/local name.
//   stopall  -> ends every component it knows about. The Studio uses this instead
//               of SSH, because a model's CPU load can starve sshd (priority 10).
//
// It runs at priority 60, above the CPU load a model may create (keep that
// below io-sock at 21), so the live view keeps working when components starve.
#include "qcs_runtime.h"

#include <arpa/inet.h>
#include <devctl.h>
#include <dirent.h>
#include <sys/procfs.h>
#include <map>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <string>
#include <vector>
#include <sys/socket.h>

namespace {

struct Mapped {
    qcs::Shm *shm = nullptr;
    ino_t ino = 0;  // start.sh deletes and recreates the object: a new inode means remap
    int coid = -1;  // connection to the component's channel for kPulseTune, kept open:
                    // detaching sends it a _PULSE_CODE_DISCONNECT at our priority (60)
};
void unmap(Mapped &m) {
    if (m.coid != -1) ConnectDetach(m.coid);
    munmap(m.shm, sizeof(qcs::Shm));
}
std::map<std::string, Mapped> g_comps;

void rescan() {
    DIR *d = opendir("/dev/shmem");
    if (!d) return;
    std::map<std::string, bool> seen;
    while (dirent *e = readdir(d)) {
        if (std::strncmp(e->d_name, "qcs_", 4) != 0) continue;
        std::string name = e->d_name + 4;
        std::string path = std::string("/") + e->d_name;
        struct stat cur{};
        if (stat((std::string("/dev/shmem") + path).c_str(), &cur) != 0) continue;
        seen[name] = true;
        auto it = g_comps.find(name);
        if (it != g_comps.end()) {
            // Same object, unless it was recreated: the inode can be reused, so also
            // remap when the process the object describes no longer exists.
            qcs::Stats st{};
            bool gone = it->second.shm && it->second.shm->stats.load(st) && st.pid > 0 && kill(st.pid, 0) == -1 &&
                        errno == ESRCH;
            if (it->second.ino == cur.st_ino && !gone) continue;
            unmap(it->second);
            g_comps.erase(it);
        }
        int fd = shm_open(path.c_str(), O_RDWR, 0);
        if (fd < 0) continue;
        struct stat st{};
        if (fstat(fd, &st) == 0 && st.st_size >= static_cast<off_t>(sizeof(qcs::Shm))) {
            void *p = mmap(nullptr, sizeof(qcs::Shm), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
            if (p != MAP_FAILED) g_comps[name] = Mapped{static_cast<qcs::Shm *>(p), cur.st_ino};
        }
        close(fd);
    }
    closedir(d);
    for (auto it = g_comps.begin(); it != g_comps.end();) {
        if (!seen.count(it->first)) {
            unmap(it->second);
            it = g_comps.erase(it);
        } else {
            ++it;
        }
    }
}

// ---- kernel data -------------------------------------------------------------
const char *state_name(unsigned s) {
    static const char *n[] = {"DEAD", "RUNNING", "READY", "STOPPED", "SEND", "RECEIVE", "REPLY", "MQ_SEND",
                              "MQ_RECEIVE", "WAITPAGE", "SIGSUSPEND", "SIGWAITINFO", "NANOSLEEP", "MUTEX", "CONDVAR",
                              "JOIN", "INTR", "SEM", "WAITCTX", "RWLOCK_R", "RWLOCK_W", "BARRIER", "PIPE", "?",
                              "CREATE", "DESTROY", "MUTEX", "TRACEBUF", "INTR_EV", "TIMER"};
    return s < sizeof n / sizeof n[0] ? n[s] : "?";
}

uint64_t now_ns() {
    timespec ts{};
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return static_cast<uint64_t>(ts.tv_sec) * 1000000000ull + static_cast<uint64_t>(ts.tv_nsec);
}

// Visit every thread of a process. Returns false if the process can't be read.
template <class F>
bool each_thread(pid_t pid, F f) {
    char path[32];
    std::snprintf(path, sizeof path, "/proc/%d/as", pid);
    int fd = open(path, O_RDONLY);
    if (fd < 0) return false;
    procfs_status st{};
    for (int tid = 1;; tid = st.tid + 1) {
        std::memset(&st, 0, sizeof st);
        st.tid = tid;
        if (devctl(fd, DCMD_PROC_TIDSTATUS, &st, sizeof st, nullptr) != EOK) break;
        f(st);
    }
    close(fd);
    return true;
}

std::map<uint64_t, std::pair<uint64_t, uint64_t>> g_prev_cpu;  // (pid<<32|tid) -> (sutime, wall)

// CPU share of a thread since the previous snapshot (0..1 of one CPU).
double cpu_share(pid_t pid, int tid, uint64_t sutime, uint64_t wall) {
    const uint64_t key = (static_cast<uint64_t>(pid) << 32) | static_cast<uint32_t>(tid);
    auto it = g_prev_cpu.find(key);
    double share = 0;
    if (it != g_prev_cpu.end() && wall > it->second.second && sutime >= it->second.first)
        share = static_cast<double>(sutime - it->second.first) / static_cast<double>(wall - it->second.second);
    g_prev_cpu[key] = {sutime, wall};
    return std::min(1.0, share);
}

void system_json(std::string &s, uint64_t wall);

void appendf(std::string &s, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
void appendf(std::string &s, const char *fmt, ...) {
    char buf[768];
    va_list ap;
    va_start(ap, fmt);
    int n = std::vsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    if (n > 0) s.append(buf, std::min<size_t>(n, sizeof buf - 1));
}
void esc(std::string &s, const char *t, size_t max) {
    s += '"';
    for (size_t i = 0; i < max && t[i]; ++i) {
        char c = t[i];
        if (c == '"' || c == '\\') s += '\\';
        if (static_cast<unsigned char>(c) >= 0x20) s += c;
    }
    s += '"';
}

// ---- kernel resources of one process -------------------------------------------
std::map<pid_t, std::string> g_names;  // pid -> program name (cache)
std::string proc_name(pid_t pid) {
    if (pid == 1) return "procnto";
    auto it = g_names.find(pid);
    if (it != g_names.end()) return it->second;
    char path[40], buf[256] = "";
    std::snprintf(path, sizeof path, "/proc/%d/exefile", pid);
    int fd = open(path, O_RDONLY);
    if (fd >= 0) {
        ssize_t n = read(fd, buf, sizeof buf - 1);
        buf[n > 0 ? n : 0] = 0;
        close(fd);
    }
    const char *b = std::strrchr(buf, '/');
    std::string name = b ? b + 1 : buf[0] ? buf : std::to_string(pid);
    if (g_names.size() > 512) g_names.clear();
    g_names[pid] = name;
    return name;
}

// "res":{...}: memory, CPU time, descriptor counts (DCMD_PROC_INFO), channels with their
// queues (DCMD_PROC_CHANNELS), timers (DCMD_PROC_TIMERS), interrupts (DCMD_PROC_IRQS) and
// where every connection goes (ConnectServerInfo).
void resources_json(std::string &s, pid_t pid) {
    char path[32];
    std::snprintf(path, sizeof path, "/proc/%d/as", pid);
    int fd = open(path, O_RDONLY);
    if (fd < 0) {
        s += ",\"res\":null";
        return;
    }
    procfs_info info{};
    devctl(fd, DCMD_PROC_INFO, &info, sizeof info, nullptr);
    appendf(s, ",\"res\":{\"mem_private\":%llu,\"cpu_ms\":%.1f,\"fds\":%u,\"chancons\":%u,\"timers_n\":%u,"
               "\"threads_n\":%u,\"uid\":%d,\"type_id\":%u",
            static_cast<unsigned long long>(info.private_mem), static_cast<double>(info.utime + info.stime) / 1e6,
            info.num_fdcons, info.num_chancons, info.num_timers, info.num_threads, info.uid, info.type_id);
    {
        procfs_channel ch[16]{};
        int n = 0;
        s += ",\"channels\":[";
        if (devctl(fd, DCMD_PROC_CHANNELS, ch, sizeof ch, &n) == EOK) {
            for (int i = 0; i < n && i < 16; ++i)
                appendf(s, "%s{\"chid\":%u,\"flags\":%u,\"send\":%u,\"receive\":%u,\"reply\":%u,\"pulse\":%u}",
                        i ? "," : "", ch[i].chid, ch[i].flags, ch[i].send_queue_depth, ch[i].receive_queue_depth,
                        ch[i].reply_queue_depth, ch[i].pulse_queue_depth);
        }
        s += ']';
    }
    {
        procfs_timer tm[16]{};
        int n = 0;
        const uint64_t now = now_ns();  // itime.nsec is the absolute expiry time
        s += ",\"timers\":[";
        if (devctl(fd, DCMD_PROC_TIMERS, tm, sizeof tm, &n) == EOK) {
            for (int i = 0; i < n && i < 16; ++i) {
                const auto &t = tm[i].info;
                appendf(s, "%s{\"id\":%d,\"interval_us\":%.1f,\"next_us\":%.1f,\"overruns\":%u,\"clock\":%d,"
                           "\"notify\":%d,\"prio\":%d,\"code\":%d}",
                        i ? "," : "", static_cast<int>(tm[i].id), static_cast<double>(t.itime.interval_nsec) / 1e3,
                        t.itime.nsec > now ? static_cast<double>(t.itime.nsec - now) / 1e3 : 0.0, t.overruns, static_cast<int>(t.clockid), t.notify,
                        t.event.sigev_priority, t.event.sigev_code);
            }
        }
        s += ']';
    }
    {
        procfs_irq irq[8]{};
        int n = 0;
        appendf(s, ",\"irqs\":%d", devctl(fd, DCMD_PROC_IRQS, irq, sizeof irq, &n) == EOK ? n : 0);
    }
    close(fd);
    // Connections: file descriptors first, then side channels (_NTO_SIDE_CHANNEL and up).
    s += ",\"conns\":[";
    bool first = true;
    int shown = 0;
    for (int base : {0, static_cast<int>(_NTO_SIDE_CHANNEL)}) {
        for (int coid = base; shown < 48;) {
            _server_info si{};
            int c = ConnectServerInfo(pid, coid, &si);
            if (c == -1 || (base == 0 && c >= static_cast<int>(_NTO_SIDE_CHANNEL))) break;
            const bool side = c >= static_cast<int>(_NTO_SIDE_CHANNEL);
            appendf(s, "%s{\"coid\":%d,\"side\":%s,\"pid\":%d,\"chid\":%d,\"to\":", first ? "" : ",",
                    side ? c - static_cast<int>(_NTO_SIDE_CHANNEL) : c, side ? "true" : "false", si.pid, si.chid);
            const std::string nm = si.pid == pid ? std::string("itself") : proc_name(si.pid);
            esc(s, nm.c_str(), nm.size());
            s += '}';
            first = false;
            ++shown;
            coid = c + 1;
        }
    }
    s += "]}";
}

// System-wide named objects: services registered with name_attach (/dev/name/local)
// and shared-memory objects (/dev/shmem) with their sizes.
void names_json(std::string &s) {
    s += ",\"names\":[";
    bool first = true;
    if (DIR *d = opendir("/dev/name/local")) {
        while (dirent *e = readdir(d)) {
            if (e->d_name[0] == '.') continue;
            if (!first) s += ',';
            first = false;
            esc(s, e->d_name, std::strlen(e->d_name));
        }
        closedir(d);
    }
    s += "],\"shm\":[";
    first = true;
    unsigned count = 0;
    if (DIR *d = opendir("/dev/shmem")) {
        while (dirent *e = readdir(d)) {
            if (e->d_name[0] == '.') continue;
            ++count;
            if (std::strncmp(e->d_name, "qcs", 3) != 0) continue;
            struct stat st{};
            std::string p = std::string("/dev/shmem/") + e->d_name;
            if (stat(p.c_str(), &st) != 0) continue;
            s += first ? "{\"name\":" : ",{\"name\":";
            first = false;
            esc(s, e->d_name, std::strlen(e->d_name));
            appendf(s, ",\"size\":%lld}", static_cast<long long>(st.st_size));
        }
        closedir(d);
    }
    appendf(s, "],\"shm_total\":%u", count);
}

struct Watched {
    std::string program;
    pid_t pid;
};
std::map<std::string, Watched> g_watch;  // component name -> existing program

// Our own cost: CPU time of each "get" (this monitor is platform load at priority 60
// for everything below it; the Studio adds it to the analysis).
double g_get_cpu_us = 0, g_get_cpu_max_us = 0;

std::string snapshot() {
    rescan();
    std::string s;
    s.reserve(16384);
    const uint64_t now = qcs::now_ms();
    const uint64_t wall = now_ns();
    appendf(s, "{\"now\":%llu,\"cpus\":%u,\"monitor\":{\"prio\":60,\"get_cpu_us\":%.1f,\"get_cpu_max_us\":%.1f},",
            static_cast<unsigned long long>(now), _syspage_ptr->num_cpu, g_get_cpu_us, g_get_cpu_max_us);
    // System-wide totals walk every process in /proc: the costly part of a snapshot,
    // and this monitor runs at priority 60. Recompute them at most every 2 s.
    static std::string sys_cache;
    static uint64_t sys_at = 0;
    if (sys_cache.empty() || wall - sys_at > 2000000000ull) {
        sys_cache.clear();
        system_json(sys_cache, wall);
        sys_at = wall;
    }
    s += sys_cache;
    names_json(s);
    s += ",\"components\":[";
    bool first = true;
    for (auto &[name, m] : g_comps) {
        if (!m.shm || m.shm->magic != qcs::kMagic) continue;
        qcs::Stats st{};
        if (!m.shm->stats.load(st)) continue;
        if (!first) s += ',';
        first = false;
        s += "{\"name\":";
        esc(s, name.c_str(), name.size());
        bool alive = kill(st.pid, 0) == 0 || errno == EPERM;
        appendf(s,
                ",\"pid\":%d,\"alive\":%s,\"prio\":%d,\"policy\":%d,\"runmask\":%u,\"period_us\":%u,"
                "\"deadline_us\":%u,\"work_us\":%u,\"ticks\":%llu,\"misses\":%llu,\"msgs_out\":%llu,"
                "\"msgs_in\":%llu,\"pulses_out\":%llu,\"pulses_in\":%llu,\"send_errors\":%llu,"
                "\"jit_us\":%.1f,\"jit_max_us\":%.1f,\"jit_win_us\":%.1f,\"resp_us\":%.1f,\"resp_max_us\":%.1f,"
                "\"lat_us\":%.1f,\"lat_max_us\":%.1f,\"state\":%u,\"value\":%.6g,\"age_ms\":%llu,\"peer\":",
                st.pid, alive ? "true" : "false", st.prio, st.policy, st.runmask, st.period_us, st.deadline_us,
                st.work_us, static_cast<unsigned long long>(st.ticks), static_cast<unsigned long long>(st.misses),
                static_cast<unsigned long long>(st.msgs_out), static_cast<unsigned long long>(st.msgs_in),
                static_cast<unsigned long long>(st.pulses_out), static_cast<unsigned long long>(st.pulses_in),
                static_cast<unsigned long long>(st.send_errors), st.jit_us, st.jit_max_us, st.jit_win_us, st.resp_us,
                st.resp_max_us, st.lat_us, st.lat_max_us, st.state, st.value,
                static_cast<unsigned long long>(st.t_ms ? now - st.t_ms : 0));
        esc(s, st.peer, sizeof st.peer);
        s += ",\"value_label\":";
        esc(s, st.value_label, sizeof st.value_label);
        appendf(s, ",\"exec_us\":%.1f,\"exec_max_us\":%.1f,\"exec_avg_us\":%.1f,\"req_us\":%.1f,\"req_max_us\":%.1f,"
                   "\"req_avg_us\":%.1f,\"reqs\":%llu,\"exec_p99_us\":%.1f,\"req_p99_us\":%.1f",
                st.exec_us, st.exec_max_us, st.exec_avg_us, st.req_us, st.req_max_us, st.req_avg_us,
                static_cast<unsigned long long>(st.reqs), st.exec_p99_us, st.req_p99_us);
        appendf(s, ",\"reply_work_us\":%u,\"load_prio\":%d,\"load_duty_pct\":%u,\"tune_gen\":%u,\"tune_err\":",
                st.reply_work_us, st.load_prio, st.load_duty_pct, st.tune_gen);
        esc(s, st.tune_err, sizeof st.tune_err);
        s += ",\"peers\":[";
        bool pf = true;
        for (const qcs::PeerStat &p : st.peers) {
            if (!p.name[0]) continue;
            s += pf ? "{\"to\":" : ",{\"to\":";
            pf = false;
            esc(s, p.name, sizeof p.name);
            appendf(s, ",\"kind\":\"%s\",\"count\":%llu,\"errors\":%u,\"lat_us\":%.1f,\"lat_max_us\":%.1f}",
                    p.kind ? "pulse" : "send", static_cast<unsigned long long>(p.count), p.errors, p.lat_us,
                    p.lat_max_us);
        }
        s += "],\"locks\":[";
        bool lf = true;
        for (const qcs::LockStat &l : st.locks) {
            if (!l.name[0]) continue;
            s += lf ? "{\"mutex\":" : ",{\"mutex\":";
            lf = false;
            esc(s, l.name, sizeof l.name);
            appendf(s, ",\"count\":%llu,\"contended\":%llu,\"wait_us\":%.1f,\"wait_max_us\":%.1f,\"hold_us\":%.1f,"
                       "\"hold_max_us\":%.1f}",
                    static_cast<unsigned long long>(l.count), static_cast<unsigned long long>(l.contended), l.wait_us,
                    l.wait_max_us, l.hold_us, l.hold_max_us);
        }
        s += "],\"threads\":[";
        bool tf = true;
        if (alive) {
            each_thread(st.pid, [&](const procfs_status &t) {
                const double share = cpu_share(st.pid, t.tid, t.sutime, wall);
                const bool blocked = t.state == STATE_SEND || t.state == STATE_REPLY;
                appendf(s,
                        "%s{\"tid\":%d,\"prio\":%u,\"real_prio\":%u,\"policy\":%u,\"state\":\"%s\",\"cpu\":%u,"
                        "\"cpu_pct\":%.1f,\"blocked_pid\":%d,\"blocked_ms\":%.1f}",
                        tf ? "" : ",", t.tid, t.priority, t.real_priority, t.policy, state_name(t.state), t.last_cpu,
                        share * 100.0, blocked ? t.blocked.connect.pid : 0,
                        static_cast<double>(t.nsec_since_block) / 1e6);
                tf = false;
            });
        }
        s += ']';
        if (alive) {
            // Kernel resources change slowly and are costly to read (connections one by
            // one): refreshed every 2 s per process.
            static std::map<pid_t, std::pair<uint64_t, std::string>> res_cache;
            auto &rc = res_cache[st.pid];
            if (rc.second.empty() || wall - rc.first > 2000000000ull) {
                rc.second.clear();
                resources_json(rc.second, st.pid);
                rc.first = wall;
            }
            s += rc.second;
            if (res_cache.size() > 64) res_cache.clear();
        }
        s += ",\"events\":[";
        uint32_t head = m.shm->head.load(std::memory_order_acquire);
        bool ef = true;
        for (uint32_t i = head > 16 ? head - 16 : 0; i < head; ++i) {
            const qcs::Event &e = m.shm->ev[i % 32];
            if (e.seq.load(std::memory_order_acquire) != i + 1) continue;
            appendf(s, "%s{\"i\":%u,\"t\":%llu,\"lvl\":%u,\"msg\":", ef ? "" : ",", i,
                    static_cast<unsigned long long>(e.t_ms), e.level);
            esc(s, e.text, sizeof e.text);
            s += '}';
            ef = false;
        }
        s += "]}";
    }
    // Existing programs the Studio runs as components ("watch"): found by program name.
    s += "],\"external\":[";
    bool xf = true;
    for (auto &[comp, w] : g_watch) {
        if (w.pid <= 0 || (kill(w.pid, 0) == -1 && errno == ESRCH)) {
            w.pid = 0;
            if (DIR *d = opendir("/proc")) {
                while (dirent *e = readdir(d)) {
                    if (e->d_name[0] < '1' || e->d_name[0] > '9') continue;
                    const pid_t pid = std::atoi(e->d_name);
                    if (proc_name(pid) == w.program) { w.pid = pid; break; }
                }
                closedir(d);
            }
        }
        s += xf ? "{\"name\":" : ",{\"name\":";
        xf = false;
        esc(s, comp.c_str(), comp.size());
        s += ",\"program\":";
        esc(s, w.program.c_str(), w.program.size());
        appendf(s, ",\"pid\":%d,\"alive\":%s,\"threads\":[", w.pid, w.pid > 0 ? "true" : "false");
        bool tf = true;
        if (w.pid > 0)
            each_thread(w.pid, [&](const procfs_status &t) {
                const double share = cpu_share(w.pid, t.tid, t.sutime, wall);
                const bool blocked = t.state == STATE_SEND || t.state == STATE_REPLY;
                appendf(s,
                        "%s{\"tid\":%d,\"prio\":%u,\"real_prio\":%u,\"policy\":%u,\"state\":\"%s\",\"cpu\":%u,"
                        "\"cpu_pct\":%.1f,\"blocked_pid\":%d,\"blocked_ms\":%.1f}",
                        tf ? "" : ",", t.tid, t.priority, t.real_priority, t.policy, state_name(t.state), t.last_cpu,
                        share * 100.0, blocked ? t.blocked.connect.pid : 0, static_cast<double>(t.nsec_since_block) / 1e6);
                tf = false;
            });
        s += ']';
        if (w.pid > 0) resources_json(s, w.pid);
        s += '}';
    }
    s += "]}\n";
    return s;
}

// watch comp=program,comp2=program2 : report these existing programs in "get".
std::string watch(const std::string &line) {
    g_watch.clear();
    std::string rest = line.size() > 6 ? line.substr(6) : "";
    size_t i = 0;
    while (i < rest.size() && g_watch.size() < 16) {
        size_t j = rest.find(',', i);
        std::string item = rest.substr(i, j == std::string::npos ? std::string::npos : j - i);
        size_t eq = item.find('=');
        if (eq != std::string::npos && eq > 0 && eq + 1 < item.size()) g_watch[item.substr(0, eq)] = {item.substr(eq + 1), 0};
        if (j == std::string::npos) break;
        i = j + 1;
    }
    return "ok " + std::to_string(g_watch.size()) + "\n";
}

// Hardware and OS layer.
void system_json(std::string &s, uint64_t wall) {
    // Per-CPU load: procnto (pid 1) has one idle thread per CPU, at priority 0.
    const unsigned ncpu = _syspage_ptr->num_cpu;
    std::vector<double> idle(ncpu, 0.0);
    each_thread(1, [&](const procfs_status &t) {
        if (t.priority == 0 && t.last_cpu < ncpu) idle[t.last_cpu] = cpu_share(1, t.tid, t.sutime, wall);
    });
    s += "\"system\":{\"cpu_busy\":[";
    for (unsigned k = 0; k < ncpu; ++k) appendf(s, "%s%.3f", k ? "," : "", std::max(0.0, 1.0 - idle[k]));
    s += ']';

    // RAM: total from the system page, free from the size of /proc (a QNX convention).
    uint64_t total = 0;
    const char *strings = SYSPAGE_ENTRY(strings)->data;
    const asinfo_entry *as = SYSPAGE_ENTRY(asinfo);
    const unsigned nas = SYSPAGE_ENTRY_SIZE(asinfo) / sizeof(asinfo_entry);
    for (unsigned i = 0; i < nas; ++i)
        if (std::strcmp(strings + as[i].name, "ram") == 0) total += as[i].end - as[i].start + 1;
    struct stat ps{};
    const uint64_t free_b = stat("/proc", &ps) == 0 ? static_cast<uint64_t>(ps.st_size) : 0;

    // Processes and threads.
    unsigned nproc = 0, nthr = 0, nfd = 0, ncc = 0, ntm = 0;
    uint64_t priv = 0;
    if (DIR *d = opendir("/proc")) {
        while (dirent *e = readdir(d)) {
            if (e->d_name[0] < '0' || e->d_name[0] > '9') continue;
            ++nproc;
            char path[48];
            std::snprintf(path, sizeof path, "/proc/%s/as", e->d_name);
            int fd = open(path, O_RDONLY);
            if (fd < 0) continue;
            procfs_info info{};
            if (devctl(fd, DCMD_PROC_INFO, &info, sizeof info, nullptr) == EOK) {
                nthr += info.num_threads;
                nfd += info.num_fdcons;
                ncc += info.num_chancons;
                ntm += info.num_timers;
                priv += info.private_mem;
            }
            close(fd);
        }
        closedir(d);
    }
    appendf(s, ",\"fds\":%u,\"chancons\":%u,\"timers\":%u,\"mem_private\":%llu", nfd, ncc, ntm,
            static_cast<unsigned long long>(priv));
    appendf(s, ",\"ram_total\":%llu,\"ram_free\":%llu,\"procs\":%u,\"threads\":%u,\"uptime_s\":%.1f,"
               "\"cycles_per_sec\":%llu}",
            static_cast<unsigned long long>(total), static_cast<unsigned long long>(free_b), nproc, nthr,
            static_cast<double>(wall) / 1e9, static_cast<unsigned long long>(SYSPAGE_ENTRY(qtime)->cycles_per_sec));
}

// ---- scan: the whole system, for "Import from QNX" ----------------------------------
uint32_t runmask_of(int fd, int tid) {
    procfs_threadctl tc{};
    tc.tid = static_cast<uint32_t>(tid);
    tc.cmd = _NTO_TCTL_RUNMASK_GET_AND_SET;
    uint32_t zero = 0;  // 0: don't change it, just report it
    std::memcpy(tc.data, &zero, sizeof zero);
    if (devctl(fd, DCMD_PROC_THREADCTL, &tc, sizeof tc, nullptr) != EOK) return 0;
    uint32_t m = 0;
    std::memcpy(&m, tc.data, sizeof m);
    return m;
}

std::string scan() {
    std::vector<pid_t> pids;
    if (DIR *d = opendir("/proc")) {
        while (dirent *e = readdir(d))
            if (e->d_name[0] >= '1' && e->d_name[0] <= '9') pids.push_back(std::atoi(e->d_name));
        closedir(d);
    }
    // CPU time per thread over 1 s. A thread blocked in MsgReceive shows the priority of
    // the last message it got, so priorities are sampled 5 times and the lowest is kept.
    std::map<uint64_t, uint64_t> t0;
    std::map<uint64_t, int> lo;
    const uint64_t w0 = now_ns();
    for (int k = 0; k < 6; ++k) {
        if (k) usleep(200000);
        for (pid_t pid : pids)
            each_thread(pid, [&](const procfs_status &t) {
                const uint64_t key = (static_cast<uint64_t>(pid) << 32) | t.tid;
                if (!k) t0[key] = t.sutime;
                auto it = lo.find(key);
                if (it == lo.end() || t.real_priority < it->second) lo[key] = t.real_priority;
            });
    }
    const double wall = static_cast<double>(now_ns() - w0);
    std::string s = "{\"window_s\":";
    appendf(s, "%.3f,\"cpus\":%u,\"self\":%d,\"procs\":[", wall / 1e9, _syspage_ptr->num_cpu, getpid());
    bool pf = true;
    for (pid_t pid : pids) {
        char path[32];
        std::snprintf(path, sizeof path, "/proc/%d/as", pid);
        int fd = open(path, O_RDWR);
        if (fd < 0) fd = open(path, O_RDONLY);
        if (fd < 0) continue;
        procfs_info info{};
        devctl(fd, DCMD_PROC_INFO, &info, sizeof info, nullptr);
        s += pf ? "{" : ",{";
        pf = false;
        const std::string nm = proc_name(pid);
        appendf(s, "\"pid\":%d,\"uid\":%d,\"mem\":%llu,\"name\":", pid, info.uid,
                static_cast<unsigned long long>(info.private_mem));
        esc(s, nm.c_str(), nm.size());
        s += ",\"threads\":[";
        bool tf = true;
        procfs_status st{};
        for (int tid = 1;; tid = st.tid + 1) {
            std::memset(&st, 0, sizeof st);
            st.tid = tid;
            if (devctl(fd, DCMD_PROC_TIDSTATUS, &st, sizeof st, nullptr) != EOK) break;
            const uint64_t key = (static_cast<uint64_t>(pid) << 32) | st.tid;
            auto it = t0.find(key);
            const double cpu = it != t0.end() ? static_cast<double>(st.sutime - it->second) / wall : 0.0;
            auto l = lo.find(key);
            appendf(s, "%s{\"tid\":%d,\"prio\":%d,\"real_prio\":%d,\"low_prio\":%d,\"policy\":%d,\"state\":\"%s\","
                       "\"cpu\":%.4f,\"runmask\":%u}",
                    tf ? "" : ",", st.tid, st.priority, st.real_priority, l != lo.end() ? l->second : st.real_priority,
                    st.policy, state_name(st.state), cpu, runmask_of(fd, st.tid));
            tf = false;
        }
        s += "],\"channels\":[";
        {
            procfs_channel ch[16]{};
            int n = 0;
            if (devctl(fd, DCMD_PROC_CHANNELS, ch, sizeof ch, &n) == EOK)
                for (int i = 0; i < n && i < 16; ++i)
                    appendf(s, "%s{\"chid\":%u,\"flags\":%u}", i ? "," : "", ch[i].chid, ch[i].flags);
        }
        s += "],\"timers\":[";
        {
            procfs_timer tm[16]{};
            int n = 0;
            if (devctl(fd, DCMD_PROC_TIMERS, tm, sizeof tm, &n) == EOK)
                for (int i = 0; i < n && i < 16; ++i)
                    appendf(s, "%s{\"interval_us\":%.1f,\"prio\":%d,\"notify\":%d}", i ? "," : "",
                            static_cast<double>(tm[i].info.itime.interval_nsec) / 1e3, tm[i].info.event.sigev_priority,
                            tm[i].info.notify);
        }
        close(fd);
        s += "],\"conns\":[";
        bool cf = true;
        for (int base : {0, static_cast<int>(_NTO_SIDE_CHANNEL)}) {
            for (int coid = base, k = 0; k < 64; ++k) {
                _server_info si{};
                int c = ConnectServerInfo(pid, coid, &si);
                if (c == -1 || (base == 0 && c >= static_cast<int>(_NTO_SIDE_CHANNEL))) break;
                appendf(s, "%s{\"pid\":%d,\"chid\":%d,\"side\":%s}", cf ? "" : ",", si.pid, si.chid,
                        c >= static_cast<int>(_NTO_SIDE_CHANNEL) ? "true" : "false");
                cf = false;
                coid = c + 1;
            }
        }
        s += "]}";
    }
    // Who owns each registered name.
    s += "],\"names\":{";
    bool nf = true;
    if (DIR *d = opendir("/dev/name/local")) {
        while (dirent *e = readdir(d)) {
            if (e->d_name[0] == '.') continue;
            int coid = name_open(e->d_name, 0);
            if (coid == -1) continue;
            _server_info si{};
            if (ConnectServerInfo(0, coid, &si) == coid) {
                if (!nf) s += ',';
                nf = false;
                esc(s, e->d_name, std::strlen(e->d_name));
                appendf(s, ":{\"pid\":%d,\"chid\":%d}", si.pid, si.chid);
            }
            name_close(coid);
        }
        closedir(d);
    }
    s += "}}\n";
    return s;
}

std::string stopall() {
    rescan();
    int n = 0;
    for (auto &[name, m] : g_comps) {
        if (!m.shm || m.shm->magic != qcs::kMagic) continue;
        qcs::Stats st{};
        if (m.shm->stats.load(st) && st.pid > 0 && kill(st.pid, SIGKILL) == 0) ++n;
    }
    return "ok " + std::to_string(n) + "\n";
}

uint32_t g_tune_gen = 0;

std::string tune(const std::string &line) {
    char name[40] = "";
    qcs::Tune t{};
    if (std::sscanf(line.c_str(), "tune %39s %d %d %u %u %u %u %u %d %u", name, &t.prio, &t.policy, &t.runmask,
                    &t.period_us, &t.work_us, &t.deadline_us, &t.reply_work_us, &t.load_prio,
                    &t.load_duty_pct) != 10)
        return "error usage: tune <name> <prio> <policy> <runmask> <period_us> <work_us> <deadline_us> "
               "<reply_work_us> <load_prio> <load_duty_pct>\n";
    if (t.prio < 1 || t.prio > 255 || t.policy < 1 || t.policy > 3 || t.load_duty_pct > 100 || t.load_prio < 1 ||
        t.load_prio > 255 || (t.period_us && t.period_us < 100) || t.period_us > 10000000 || t.work_us > 10000000 ||
        t.reply_work_us > 10000000)
        return "error value out of range\n";
    rescan();
    auto it = g_comps.find(name);
    if (it == g_comps.end() || !it->second.shm || it->second.shm->magic != qcs::kMagic)
        return "error not running\n";
    Mapped &mp = it->second;
    qcs::Shm *shm = mp.shm;
    qcs::Stats st{};
    shm->stats.load(st);
    t.gen = std::max(g_tune_gen, st.tune_gen) + 1;
    g_tune_gen = t.gen;
    shm->tune.store(t);
    // Wake its event loop; otherwise a component without a timer or traffic would
    // only see the settings at its next message.
    if (shm->pid > 0 && shm->chid >= 0) {
        if (mp.coid == -1) mp.coid = ConnectAttach(0, shm->pid, shm->chid, _NTO_SIDE_CHANNEL, 0);
        if (mp.coid == -1 || MsgSendPulse(mp.coid, t.prio, qcs::kPulseTune, 0) == -1)
            return "ok " + std::to_string(t.gen) + " (no pulse: " + strerror(errno) + ")\n";
    }
    return "ok " + std::to_string(t.gen) + "\n";
}

bool serve(int c, std::string &buf) {
    char chunk[512];
    ssize_t n = recv(c, chunk, sizeof chunk, 0);
    if (n <= 0) return false;
    buf.append(chunk, n);
    if (buf.size() > 4096) return false;
    size_t pos;
    while ((pos = buf.find('\n')) != std::string::npos) {
        std::string line = buf.substr(0, pos);
        buf.erase(0, pos + 1);
        if (!line.empty() && line.back() == '\r') line.pop_back();
        const uint64_t c0 = qcs::cpu_ns();
        std::string out = line == "get"                   ? snapshot()
                          : line == "stopall"             ? stopall()
                          : line == "scan"                ? scan()
                          : line.compare(0, 6, "watch ") == 0 ? watch(line)
                          : line.compare(0, 5, "tune ") == 0 ? tune(line)
                                                            : "error unknown command\n";
        if (line == "get") {
            g_get_cpu_us = static_cast<double>(qcs::cpu_ns() - c0) / 1e3;
            g_get_cpu_max_us = std::max(g_get_cpu_max_us, g_get_cpu_us);
        }
        if (send(c, out.data(), out.size(), 0) < 0) return false;
    }
    return true;
}

}  // namespace

int main() {
    sched_param sp{};
    sp.sched_priority = 60;
    pthread_setschedparam(pthread_self(), SCHED_RR, &sp);

    int s = socket(AF_INET, SOCK_STREAM, 0);
    int one = 1;
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(8090);
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(s, reinterpret_cast<sockaddr *>(&addr), sizeof addr) != 0 || listen(s, 4) != 0) {
        std::perror("bind/listen");
        return 1;
    }
    std::printf("qcs_monitor listening on tcp/8090\n");
    std::fflush(stdout);
    constexpr int kMax = 8;
    pollfd fds[kMax + 1]{};
    std::string bufs[kMax + 1];
    fds[0] = {s, POLLIN, 0};
    int nfds = 1;
    for (;;) {
        if (poll(fds, nfds, -1) < 0) continue;
        for (int i = nfds - 1; i >= 1; --i) {
            if (!(fds[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
            if (!serve(fds[i].fd, bufs[i])) {
                close(fds[i].fd);
                fds[i] = fds[nfds - 1];
                bufs[i] = std::move(bufs[nfds - 1]);
                bufs[nfds - 1].clear();
                --nfds;
            }
        }
        if (fds[0].revents & POLLIN) {
            int c = accept(s, nullptr, nullptr);
            if (c >= 0 && nfds <= kMax) {
                setsockopt(c, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
                fds[nfds] = {c, POLLIN, 0};
                bufs[nfds].clear();
                ++nfds;
            } else if (c >= 0) {
                close(c);
            }
        }
    }
}
