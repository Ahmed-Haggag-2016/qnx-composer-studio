// SPDX-License-Identifier: Apache-2.0
// QNX Composer Studio runtime (target side).
//
// Generated components include this header. It does only three things the
// generated code shouldn't have to spell out every time:
//   1. publish live statistics to shared memory (/qcs_<name>) for qcs_monitor
//   2. pick up live tuning written by qcs_monitor into the same object (the
//      generated apply_tune() then makes the QNX calls)
//   3. small helpers: busy work, timing, logging
// Every QNX call that configures the component (scheduling, runmask, channels,
// timers, message passing, resource managers) is written out in the generated
// file itself, so you can read and change it.
#pragma once

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <pthread.h>
#include <sys/mman.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>
#include <sys/stat.h>
#include <sys/syspage.h>
#include <time.h>
#include <mutex>
#include <type_traits>
#include <unistd.h>

namespace qcs {

inline constexpr uint32_t kMagic = 0x51435332;  // "QCS2"
inline constexpr int kPulseTick = _PULSE_CODE_MINAVAIL;      // the component's own timer
inline constexpr int kPulseUser = _PULSE_CODE_MINAVAIL + 1;  // a pulse from another component
inline constexpr int kPulseTune = _PULSE_CODE_MINAVAIL + 2;  // qcs_monitor: new live settings
inline constexpr uint16_t kMsgType = _IO_MAX + 0x51;         // a message from another component

struct Msg {        // what components send each other
    uint16_t type;  // kMsgType
    uint16_t len;   // payload bytes used
    uint32_t seq;
    uint64_t sent_cycles;
    char payload[240];
};
struct Reply {
    int32_t status;
    uint32_t seq;
    double value;   // the server's "value" (see Component::set_value)
};

inline uint64_t cps() { return SYSPAGE_ENTRY(qtime)->cycles_per_sec; }
inline double cycles_to_us(uint64_t c) { return static_cast<double>(c) * 1e6 / static_cast<double>(cps()); }
inline uint64_t now_ms() {
    timespec ts{};
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return static_cast<uint64_t>(ts.tv_sec) * 1000ull + static_cast<uint64_t>(ts.tv_nsec) / 1000000ull;
}

// CPU time this thread has used, in ns (precise on QNX 8: about 160 ns per call).
inline uint64_t cpu_ns() {
    timespec ts{};
    clock_gettime(CLOCK_THREAD_CPUTIME_ID, &ts);
    return static_cast<uint64_t>(ts.tv_sec) * 1000000000ull + static_cast<uint64_t>(ts.tv_nsec);
}

// Use `us` microseconds of CPU time: stands in for real computation. CPU time, not
// wall time, so a period that is preempted still does all its work (as the model,
// the simulator and the analysis assume).
inline void busy_us(uint32_t us) {
    if (!us) return;
    const uint64_t end = cpu_ns() + static_cast<uint64_t>(us) * 1000ull;
    while (cpu_ns() < end) {
    }
}

// Stay busy for `us` microseconds of wall time (CPU load threads: busy a share of each
// 10 ms, as the simulator models them, however much of it they actually get).
inline void busy_wall_us(uint32_t us) {
    if (!us) return;
    const uint64_t end = ClockCycles() + static_cast<uint64_t>(us) * cps() / 1000000ull;
    while (ClockCycles() < end) {
    }
}

// Single-writer seqlock: the monitor can never block the component.
template <class T>
struct SeqBox {
    static_assert(std::is_trivially_copyable_v<T>);
    std::atomic<uint32_t> seq;
    T value;
    void store(const T &v) {
        uint32_t s = seq.load(std::memory_order_relaxed);
        s += (s & 1u);
        seq.store(s + 1, std::memory_order_relaxed);
        std::atomic_thread_fence(std::memory_order_release);
        std::memcpy(&value, &v, sizeof(T));
        seq.store(s + 2, std::memory_order_release);
    }
    bool load(T &out) const {
        for (int i = 0; i < 1000; ++i) {
            uint32_t s1 = seq.load(std::memory_order_acquire);
            if (s1 & 1u) continue;
            std::memcpy(&out, &value, sizeof(T));
            std::atomic_thread_fence(std::memory_order_acquire);
            if (seq.load(std::memory_order_relaxed) == s1) return true;
        }
        return false;
    }
};

enum State : uint32_t { kIdle = 0, kWorking, kSending, kReplying, kStarting, kLocking };

inline constexpr int kMaxPeers = 6;
struct PeerStat {      // traffic to one other component
    char name[24];
    uint32_t kind;     // 0 MsgSend, 1 pulse
    uint32_t errors;
    uint64_t count;
    float lat_us, lat_max_us;  // MsgSend round trip
};

inline constexpr int kMaxLocks = 4;
struct LockStat {      // one mutex this component locks
    char name[24];
    uint64_t count, contended;  // locks, and how many found it taken
    float wait_us, wait_max_us; // time in pthread_mutex_lock()
    float hold_us, hold_max_us; // time between lock and unlock
};

struct Stats {
    int32_t pid, prio, policy;
    uint32_t runmask;
    uint32_t period_us, deadline_us, work_us;
    uint64_t ticks, misses;
    uint64_t msgs_out, msgs_in, pulses_out, pulses_in, send_errors;
    float jit_us, jit_max_us, jit_win_us;  // timer release jitter: now, worst, worst in the last second
    float resp_us, resp_max_us;            // release-to-completion time of a period
    float lat_us, lat_max_us;              // MsgSend round trip
    uint32_t state;                        // State
    char peer[32];                         // whom we're sending to (kSending)
    PeerStat peers[kMaxPeers];
    double value;                          // free for custom code (set_value)
    char value_label[24];
    uint64_t t_ms;
    uint32_t reply_work_us;                // work per request (servers)
    int32_t load_prio;                     // CPU load threads
    uint32_t load_duty_pct;
    uint32_t tune_gen;                     // last live-tuning generation applied (0 = none)
    char tune_err[64];                     // what QNX refused in that tuning, if anything
    LockStat locks[kMaxLocks];
    // CPU time actually used (CLOCK_THREAD_CPUTIME_ID), for "Calibrate from QNX":
    float exec_us, exec_max_us, exec_avg_us;   // per period, from tick_begin to tick_end
    float req_us, req_max_us, req_avg_us;      // per request served (got_message to replied)
    uint64_t reqs;
    float exec_p99_us, req_p99_us;             // 99th percentile (a VM stall can inflate the max)
};

// Percentiles of a stream of durations: 5% wide buckets from 1 µs to about 30 s.
struct Hist {
    static constexpr int kN = 360;
    uint32_t n[kN]{};
    uint64_t total = 0;
    static int bucket(double us) {
        if (us < 1.0) return 0;
        const int b = static_cast<int>(std::log(us) / std::log(1.05)) + 1;
        return b >= kN ? kN - 1 : b;
    }
    void add(double us) { n[bucket(us)]++; total++; }
    float pct(double p) const {  // upper edge of the bucket holding the p-quantile
        uint64_t want = static_cast<uint64_t>(std::ceil(p * static_cast<double>(total))), seen = 0;
        for (int i = 0; i < kN; ++i)
            if ((seen += n[i]) >= want && want) return static_cast<float>(std::pow(1.05, i));
        return 0;
    }
    void clear() { *this = Hist{}; }
};

// Live settings, written by qcs_monitor ("tune" command), read by the component
// between events. All fields are always set; gen changes on every write.
struct Tune {
    uint32_t gen;
    int32_t prio, policy;    // SCHED_FIFO 1, SCHED_RR 2, SCHED_OTHER 3
    uint32_t runmask;        // 0 = any CPU
    uint32_t period_us, work_us, deadline_us, reply_work_us;
    int32_t load_prio;
    uint32_t load_duty_pct;
};

struct Event {
    std::atomic<uint32_t> seq;  // index + 1 once complete
    uint32_t level;             // 0 info, 1 warn, 2 alarm
    uint64_t t_ms;
    char text[96];
};

struct Shm {
    uint32_t magic;
    char name[32];
    SeqBox<Stats> stats;
    std::atomic<uint32_t> head;
    Event ev[32];
    int32_t pid, chid;       // where qcs_monitor sends kPulseTune
    SeqBox<Tune> tune;       // written by qcs_monitor only
};

class Component {
public:
    explicit Component(const char *name) {
        std::snprintf(name_, sizeof name_, "%s", name);
        std::setvbuf(stdout, nullptr, _IOLBF, 0);
        char path[48];
        std::snprintf(path, sizeof path, "/qcs_%s", name);
        int fd = shm_open(path, O_RDWR | O_CREAT, 0644);
        if (fd >= 0) {
            if (ftruncate(fd, sizeof(Shm)) == 0) {
                void *p = mmap(nullptr, sizeof(Shm), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
                if (p != MAP_FAILED) shm_ = static_cast<Shm *>(p);
            }
            close(fd);
        }
        if (shm_) {
            std::memset(static_cast<void *>(shm_), 0, sizeof(Shm));
            shm_->magic = kMagic;
            std::snprintf(shm_->name, sizeof shm_->name, "%s", name);
        }
        st_.pid = getpid();
        st_.state = kStarting;
        period_cyc_ = 0;
    }

    // Describe the configuration once it has been applied (shown in the dashboard).
    void configured(int prio, int policy, uint32_t runmask, uint32_t period_us, uint32_t deadline_us,
                    uint32_t work_us) {
        st_.prio = prio;
        st_.policy = policy;
        st_.runmask = runmask;
        st_.period_us = period_us;
        st_.deadline_us = deadline_us ? deadline_us : period_us;
        st_.work_us = work_us;
        period_cyc_ = static_cast<double>(period_us) * static_cast<double>(cps()) / 1e6;
        st_.state = kIdle;
        publish();
    }

    // The channel the event loop receives on: qcs_monitor sends kPulseTune here.
    void channel(int chid) {
        if (!shm_) return;
        shm_->chid = chid;
        shm_->pid = getpid();
    }

    // Initial settings of the CPU load threads (they follow later live tuning).
    void load_config(int prio, uint32_t duty_pct, uint32_t runmask) {
        load_prio_ = prio;
        load_duty_ = duty_pct;
        load_mask_ = runmask;
        st_.load_prio = prio;
        st_.load_duty_pct = duty_pct;
    }
    void reply_config(uint32_t us) { reply_us_ = us; st_.reply_work_us = us; }

    // True when qcs_monitor has written settings this component hasn't applied yet.
    bool tune_pending(Tune &t) const {
        return shm_ && shm_->tune.load(t) && t.gen != 0 && t.gen != st_.tune_gen;
    }
    // Record what apply_tune() did. err: what QNX refused ("" = everything applied).
    void tuned(const Tune &t, const char *err) {
        st_.prio = t.prio;
        st_.policy = t.policy;
        st_.runmask = t.runmask;
        if (t.period_us) {
            st_.period_us = t.period_us;
            period_cyc_ = static_cast<double>(t.period_us) * static_cast<double>(cps()) / 1e6;
            have_latest_ = false;  // the timer was re-armed: re-anchor release times
        }
        st_.deadline_us = t.deadline_us ? t.deadline_us : st_.period_us;
        st_.work_us = t.work_us;
        reply_us_ = t.reply_work_us;
        st_.reply_work_us = t.reply_work_us;
        load_prio_ = t.load_prio;
        load_duty_ = std::min<uint32_t>(t.load_duty_pct, 100);
        load_mask_ = t.runmask;
        load_gen_.fetch_add(1, std::memory_order_release);
        st_.load_prio = t.load_prio;
        st_.load_duty_pct = load_duty_;
        st_.tune_gen = t.gen;
        std::snprintf(st_.tune_err, sizeof st_.tune_err, "%s", err ? err : "");
        // Fresh worst cases, so the dashboard shows the effect of the new settings.
        st_.resp_max_us = st_.jit_max_us = st_.lat_max_us = 0;
        for (PeerStat &p : st_.peers) p.lat_max_us = 0;
        for (LockStat &l : st_.locks) l.wait_max_us = l.hold_max_us = 0;
        st_.exec_max_us = st_.req_max_us = 0;
        exec_h_.clear();
        req_h_.clear();
        publish();
        if (err && *err) log(1, "live tuning %u: %s", t.gen, err);
        else log(0, "live tuning %u: priority %d, every %u us, work %u us", t.gen, t.prio, st_.period_us, t.work_us);
    }
    uint32_t work_us() const { return st_.work_us; }
    uint32_t reply_work_us() const { return reply_us_; }
    int load_prio() const { return load_prio_.load(std::memory_order_relaxed); }
    uint32_t load_duty() const { return load_duty_.load(std::memory_order_relaxed); }
    uint32_t load_mask() const { return load_mask_.load(std::memory_order_relaxed); }
    uint32_t load_gen() const { return load_gen_.load(std::memory_order_acquire); }

    // Tell the runtime which timer drives this component, so it can measure
    // lateness from the kernel's own schedule (see tick_begin).
    void use_timer(timer_t tid) { tid_ = tid; has_tid_ = true; }

    // Call at the start and end of every timer period.
    // When was this period released? timer_gettime() gives the time to the next
    // expiry, so the latest expiry was (next - period). Counting expirations from
    // there gives the backlog of queued pulses, without drift between the
    // nominal period and the clock's real tick.
    void tick_begin() {
        const uint64_t now = ClockCycles();
        if (has_tid_ && period_cyc_ > 0) {
            itimerspec its{};
            timer_gettime(tid_, &its);
            const double rem = (static_cast<double>(its.it_value.tv_sec) * 1e9 + its.it_value.tv_nsec) *
                               static_cast<double>(cps()) / 1e9;
            const double latest = static_cast<double>(now) + rem - period_cyc_;
            // k = timer expirations since the previous period started.
            //   k >= 1: we're handling the oldest of them, released (k-1) periods before the latest.
            //   k == 0: no new expiry, so this pulse was queued: one period after the previous one.
            // Every k >= 1 re-anchors on the kernel's own expiry time, so a rounding glitch
            // costs at most one wrong sample instead of shifting every later one.
            double rel = latest;
            if (have_latest_) {
                const double k = std::round((latest - prev_latest_) / period_cyc_);
                rel = k <= 0 ? prev_release_ + period_cyc_ : latest - (k - 1) * period_cyc_;
            }
            rel = std::min(rel, static_cast<double>(now));
            prev_latest_ = latest;
            prev_release_ = rel;
            have_latest_ = true;
            release_ = static_cast<uint64_t>(std::max(0.0, rel));
        } else {
            if (!first_) first_ = now;
            release_ = first_ + static_cast<uint64_t>(static_cast<double>(st_.ticks) * period_cyc_);
        }
        exec0_ = cpu_ns();
        const double late = now > release_ ? cycles_to_us(now - release_) : 0.0;
        st_.jit_us = static_cast<float>(late);  // release jitter: how late this period started
        st_.jit_max_us = std::max(st_.jit_max_us, st_.jit_us);
        win_ = std::max(win_, st_.jit_us);
        st_.state = kWorking;
    }
    void tick_end() {
        const uint64_t now = ClockCycles();
        st_.resp_us = static_cast<float>(now > release_ ? cycles_to_us(now - release_) : 0.0);
        st_.resp_max_us = std::max(st_.resp_max_us, st_.resp_us);
        if (st_.deadline_us && st_.resp_us > st_.deadline_us) st_.misses++;
        st_.exec_us = static_cast<float>((cpu_ns() - exec0_) / 1000.0);
        st_.exec_max_us = std::max(st_.exec_max_us, st_.exec_us);
        st_.exec_avg_us = st_.ticks ? st_.exec_avg_us + (st_.exec_us - st_.exec_avg_us) / std::min<double>(st_.ticks + 1, 1000)
                                    : st_.exec_us;
        exec_h_.add(st_.exec_us);
        if (st_.ticks % 50 == 0) st_.exec_p99_us = exec_h_.pct(0.99);
        st_.ticks++;
        st_.state = kIdle;
        const uint64_t ms = now_ms();
        if (ms - win_start_ >= 1000) {
            st_.jit_win_us = win_;
            win_ = 0;
            win_start_ = ms;
        }
        publish();
    }

    // Blocking request to another component's channel. Records the round-trip time.
    int send(int coid, const char *peer, const void *data, size_t len, Reply *reply) {
        Msg m{};
        m.type = kMsgType;
        m.len = static_cast<uint16_t>(len > sizeof m.payload ? sizeof m.payload : len);
        m.seq = ++seq_;
        if (data && m.len) std::memcpy(m.payload, data, m.len);
        st_.state = kSending;
        std::snprintf(st_.peer, sizeof st_.peer, "%s", peer);
        publish();
        const uint64_t t0 = ClockCycles();
        m.sent_cycles = t0;
        Reply r{};
        int rc = MsgSend(coid, &m, sizeof(Msg) - sizeof m.payload + m.len, &r, sizeof r);
        const double lat = cycles_to_us(ClockCycles() - t0);
        st_.state = kWorking;
        st_.peer[0] = 0;
        PeerStat *ps = peer_stat(peer_name_or(peer), 0);
        if (rc == -1) {
            st_.send_errors++;
            if (ps) ps->errors++;
            return -1;
        }
        st_.msgs_out++;
        st_.lat_us = static_cast<float>(lat);
        st_.lat_max_us = std::max(st_.lat_max_us, st_.lat_us);
        if (ps) {
            ps->count++;
            ps->lat_us = static_cast<float>(lat);
            ps->lat_max_us = std::max(ps->lat_max_us, ps->lat_us);
        }
        if (reply) *reply = r;
        return 0;
    }
    void sent_pulse(const char *to = nullptr) {
        st_.pulses_out++;
        if (PeerStat *ps = to ? peer_stat(to, 1) : nullptr) ps->count++;
    }
    // Mutex timing: lock_begin() before pthread_mutex_lock(), locked() once it returns,
    // unlocked() after pthread_mutex_unlock().
    uint64_t lock_begin(int i, const char *mutex) {
        if (i >= 0 && i < kMaxLocks && !st_.locks[i].name[0])
            std::snprintf(st_.locks[i].name, sizeof st_.locks[i].name, "%s", mutex);
        st_.state = kLocking;
        std::snprintf(st_.peer, sizeof st_.peer, "%s", mutex);
        publish();
        return ClockCycles();
    }
    void locked(int i, uint64_t t0) {
        lock_t_ = ClockCycles();
        st_.state = kWorking;
        st_.peer[0] = 0;
        if (i < 0 || i >= kMaxLocks) return;
        LockStat &l = st_.locks[i];
        l.count++;
        l.wait_us = static_cast<float>(cycles_to_us(lock_t_ - t0));
        if (l.wait_us > 2.0f) l.contended++;  // it had to wait: someone else held it
        l.wait_max_us = std::max(l.wait_max_us, l.wait_us);
    }
    void unlocked(int i) {
        if (i < 0 || i >= kMaxLocks) return;
        LockStat &l = st_.locks[i];
        l.hold_us = static_cast<float>(cycles_to_us(ClockCycles() - lock_t_));
        l.hold_max_us = std::max(l.hold_max_us, l.hold_us);
    }

    // Worker threads (server.threads > 1): the same, with each worker's own start time,
    // and the statistics updated under a lock.
    uint64_t worker_got_message() {
        std::lock_guard<std::mutex> g(lock_);
        st_.msgs_in++;
        return cpu_ns();
    }
    void worker_replied(uint64_t t0) {
        const uint64_t now = cpu_ns();
        std::lock_guard<std::mutex> g(lock_);
        st_.req_us = static_cast<float>((now - t0) / 1000.0);
        st_.req_max_us = std::max(st_.req_max_us, st_.req_us);
        st_.req_avg_us = st_.reqs ? st_.req_avg_us + (st_.req_us - st_.req_avg_us) / std::min<double>(st_.reqs + 1, 1000)
                                  : st_.req_us;
        req_h_.add(st_.req_us);
        if (st_.reqs % 50 == 0) st_.req_p99_us = req_h_.pct(0.99);
        st_.reqs++;
        publish();
    }
    void worker_got_pulse() {
        std::lock_guard<std::mutex> g(lock_);
        st_.pulses_in++;
        publish();
    }
    // The main thread takes the same lock around its own updates when there are workers.
    std::mutex &stats_lock() { return lock_; }

    void got_message() {
        st_.msgs_in++;
        st_.state = kReplying;
        req0_ = cpu_ns();
    }
    void replied() {
        st_.req_us = static_cast<float>((cpu_ns() - req0_) / 1000.0);
        st_.req_max_us = std::max(st_.req_max_us, st_.req_us);
        st_.req_avg_us = st_.reqs ? st_.req_avg_us + (st_.req_us - st_.req_avg_us) / std::min<double>(st_.reqs + 1, 1000)
                                  : st_.req_us;
        req_h_.add(st_.req_us);
        if (st_.reqs % 50 == 0) st_.req_p99_us = req_h_.pct(0.99);
        st_.reqs++;
        st_.state = kIdle;
        publish();
    }
    void got_pulse() { st_.pulses_in++; publish(); }

    void set_value(double v, const char *label = nullptr) {
        st_.value = v;
        if (label) std::snprintf(st_.value_label, sizeof st_.value_label, "%s", label);
    }
    double value() const { return st_.value; }

    __attribute__((format(printf, 3, 4))) void log(uint32_t level, const char *fmt, ...) {
        char text[96];
        va_list ap;
        va_start(ap, fmt);
        std::vsnprintf(text, sizeof text, fmt, ap);
        va_end(ap);
        std::printf("[%s] %s\n", name_, text);
        if (!shm_) return;
        uint32_t idx = shm_->head.fetch_add(1, std::memory_order_relaxed);
        Event &e = shm_->ev[idx % 32];
        e.seq.store(0, std::memory_order_relaxed);
        e.level = level;
        e.t_ms = now_ms();
        std::snprintf(e.text, sizeof e.text, "%s", text);
        e.seq.store(idx + 1, std::memory_order_release);
    }

    void publish() {
        st_.t_ms = now_ms();
        if (shm_) shm_->stats.store(st_);
    }
    const char *name() const { return name_; }
    uint64_t ticks() const { return st_.ticks; }

private:
    static const char *peer_name_or(const char *p) { return p ? p : "?"; }
    PeerStat *peer_stat(const char *name, uint32_t kind) {
        for (PeerStat &p : st_.peers) {
            if (p.name[0] == 0) {
                std::snprintf(p.name, sizeof p.name, "%s", name);
                p.kind = kind;
                return &p;
            }
            if (std::strcmp(p.name, name) == 0 && p.kind == kind) return &p;
        }
        return nullptr;
    }
    char name_[32]{};
    Shm *shm_ = nullptr;
    Stats st_{};
    double period_cyc_ = 0;
    uint64_t first_ = 0, release_ = 0, win_start_ = 0;
    timer_t tid_{};
    bool has_tid_ = false, have_latest_ = false;
    double prev_latest_ = 0, prev_release_ = 0;
    float win_ = 0;
    uint32_t seq_ = 0;
    uint32_t reply_us_ = 0;
    uint64_t lock_t_ = 0, exec0_ = 0, req0_ = 0;
    std::mutex lock_;
    Hist exec_h_, req_h_;
    std::atomic<int> load_prio_{10};
    std::atomic<uint32_t> load_duty_{0}, load_mask_{0}, load_gen_{0};
};

// A pthread mutex in shared memory (/dev/shmem/<path>), usable by several processes.
// The first process to get there creates the object (O_EXCL) and calls init(attr) to
// set the protocol; the others wait until it is ready. start.sh removes old objects.
struct SharedMutex {
    std::atomic<uint32_t> ready;
    pthread_mutex_t m;
};
template <class F>
pthread_mutex_t *shared_mutex(const char *path, F init) {
    bool created = true;
    int fd = shm_open(path, O_RDWR | O_CREAT | O_EXCL, 0666);
    if (fd == -1 && errno == EEXIST) {
        created = false;
        fd = shm_open(path, O_RDWR, 0);
    }
    if (fd == -1) return nullptr;
    if (created) {
        fchmod(fd, 0666);  // components run as different users
        if (ftruncate(fd, sizeof(SharedMutex)) == -1) {
            close(fd);
            return nullptr;
        }
    }
    void *p = MAP_FAILED;
    for (int i = 0; i < 200 && p == MAP_FAILED; ++i) {  // the creator may not have sized it yet
        struct stat st{};
        if (fstat(fd, &st) == 0 && st.st_size >= static_cast<off_t>(sizeof(SharedMutex)))
            p = mmap(nullptr, sizeof(SharedMutex), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
        else
            usleep(5000);
    }
    close(fd);
    if (p == MAP_FAILED) return nullptr;
    auto *sm = static_cast<SharedMutex *>(p);
    if (created) {
        pthread_mutexattr_t a;
        pthread_mutexattr_init(&a);
        pthread_mutexattr_setpshared(&a, PTHREAD_PROCESS_SHARED);
        init(a);
        const int e = pthread_mutex_init(&sm->m, &a);
        pthread_mutexattr_destroy(&a);
        if (e != 0) {
            errno = e;
            return nullptr;
        }
        sm->ready.store(1, std::memory_order_release);
    } else {
        for (int i = 0; i < 400 && !sm->ready.load(std::memory_order_acquire); ++i) usleep(5000);
        if (!sm->ready.load(std::memory_order_acquire)) {
            errno = ETIMEDOUT;
            return nullptr;
        }
    }
    return &sm->m;
}

// Connect to another component by name (name_open). Returns -1 until it exists.
inline int open_peer(const char *name) { return name_open(name, 0); }

}  // namespace qcs
