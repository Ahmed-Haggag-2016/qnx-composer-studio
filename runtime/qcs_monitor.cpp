// SPDX-License-Identifier: Apache-2.0
// qcs_monitor: reads every component's /qcs_<name> statistics (read-only) and
// serves them as JSON on TCP 8090 for the Composer Studio dashboard.
//
//   get      -> {"now":..., "components":[{...}, ...]}
//   stopall  -> ends every component it knows about. The Studio uses this instead
//               of SSH, because a model's CPU load can starve sshd (priority 10).
//
// It runs at priority 60, above the CPU load a model may create (keep that
// below io-sock at 21), so the live view keeps working when components starve.
#include "qcs_runtime.h"

#include <arpa/inet.h>
#include <dirent.h>
#include <map>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <string>
#include <sys/socket.h>

namespace {

struct Mapped {
    const qcs::Shm *shm = nullptr;
    ino_t ino = 0;  // start.sh deletes and recreates the object: a new inode means remap
};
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
            munmap(const_cast<qcs::Shm *>(it->second.shm), sizeof(qcs::Shm));
            g_comps.erase(it);
        }
        int fd = shm_open(path.c_str(), O_RDONLY, 0);
        if (fd < 0) continue;
        struct stat st{};
        if (fstat(fd, &st) == 0 && st.st_size >= static_cast<off_t>(sizeof(qcs::Shm))) {
            void *p = mmap(nullptr, sizeof(qcs::Shm), PROT_READ, MAP_SHARED, fd, 0);
            if (p != MAP_FAILED) g_comps[name] = Mapped{static_cast<const qcs::Shm *>(p), cur.st_ino};
        }
        close(fd);
    }
    closedir(d);
    for (auto it = g_comps.begin(); it != g_comps.end();) {
        if (!seen.count(it->first)) {
            munmap(const_cast<qcs::Shm *>(it->second.shm), sizeof(qcs::Shm));
            it = g_comps.erase(it);
        } else {
            ++it;
        }
    }
}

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

std::string snapshot() {
    rescan();
    std::string s;
    s.reserve(16384);
    const uint64_t now = qcs::now_ms();
    appendf(s, "{\"now\":%llu,\"cpus\":%u,\"components\":[", static_cast<unsigned long long>(now),
            _syspage_ptr->num_cpu);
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
    s += "]}\n";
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
        std::string out = line == "get" ? snapshot() : line == "stopall" ? stopall() : "error unknown command\n";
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
