// SPDX-License-Identifier: Apache-2.0
// qcs_bench: measures the QNX kernel costs the Composer model needs, on this target.
//
// All threads run on CPU0 above every application priority (200-250), so what is
// measured is the kernel and the platform (a VM's stalls included), not other work.
//   msg     MsgSend round trip, 0-byte message, client and server threads on one CPU
//           at the same priority (two context switches and the kernel's copy path)
//   pulse   from MsgSendPulse in a thread at priority 200 until a thread at 201 on the
//           same CPU returns from MsgReceive: pulse delivery + preemption + switch
//   jitter  a 1 ms timer delivering pulses to a thread at priority 250: how far each
//           release lands from a straight line fitted through all of them (so the
//           clock's own drift doesn't count)
//
// Prints one JSON line: for each, min, p50, p99, p99.9 and max in microseconds.
#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <pthread.h>
#include <sched.h>
#include <sys/neutrino.h>
#include <sys/syspage.h>
#include <time.h>
#include <unistd.h>
#include <vector>

static double cps() { return static_cast<double>(SYSPAGE_ENTRY(qtime)->cycles_per_sec); }
static double us(uint64_t cycles) { return static_cast<double>(cycles) * 1e6 / cps(); }

static void setup(int prio, unsigned cpu_mask) {
    sched_param sp{};
    sp.sched_priority = prio;
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
    ThreadCtl(_NTO_TCTL_RUNMASK, reinterpret_cast<void *>(static_cast<uintptr_t>(cpu_mask)));
}

static void stats(const char *name, std::vector<double> v, bool last) {
    std::sort(v.begin(), v.end());
    auto at = [&](double p) { return v.empty() ? 0.0 : v[std::min(v.size() - 1, static_cast<size_t>(p * (v.size() - 1)))]; };
    std::printf("\"%s\":{\"n\":%zu,\"min\":%.2f,\"p50\":%.2f,\"p99\":%.2f,\"p999\":%.2f,\"max\":%.2f}%s", name, v.size(),
                at(0), at(0.5), at(0.99), at(0.999), v.empty() ? 0.0 : v.back(), last ? "" : ",");
}

// ---- MsgSend round trip -----------------------------------------------------------
static int g_chid = -1;
static void *server(void *) {
    setup(200, 1);
    char buf[16];
    for (;;) {
        rcvid_t r = MsgReceive(g_chid, buf, sizeof buf, nullptr);
        if (r > 0) MsgReply(r, 0, nullptr, 0);
        else if (r == 0) break;  // pulse: stop
    }
    return nullptr;
}

// ---- pulse latency ----------------------------------------------------------------
static std::vector<double> g_pulse;
static std::atomic<int> g_ready{0};
static void *receiver(void *arg) {
    setup(201, 1);
    const int chid = *static_cast<int *>(arg);
    _pulse p{};
    g_ready = 1;
    for (;;) {
        if (MsgReceive(chid, &p, sizeof p, nullptr) != 0) continue;
        const uint32_t now = static_cast<uint32_t>(ClockCycles());
        if (p.code == _PULSE_CODE_MINAVAIL + 1) break;
        g_pulse.push_back(us(static_cast<uint32_t>(now - static_cast<uint32_t>(p.value.sival_int))));
    }
    return nullptr;
}

int main(int argc, char **argv) {
    const int n = argc > 1 ? std::atoi(argv[1]) : 3000;
    std::printf("{");

    // msg
    {
        setup(200, 1);
        g_chid = ChannelCreate(0);
        pthread_t t;
        pthread_create(&t, nullptr, server, nullptr);
        const int coid = ConnectAttach(0, 0, g_chid, _NTO_SIDE_CHANNEL, 0);
        std::vector<double> v;
        v.reserve(n);
        for (int i = 0; i < n + 100; ++i) {
            const uint64_t a = ClockCycles();
            MsgSend(coid, nullptr, 0, nullptr, 0);
            if (i >= 100) v.push_back(us(ClockCycles() - a));  // skip warm-up
        }
        pthread_detach(t);  // left in MsgReceive; the process exits at the end
        stats("msg", v, false);
    }
    // pulse
    {
        setup(200, 1);
        int chid = ChannelCreate(0);
        pthread_t t;
        pthread_create(&t, nullptr, receiver, &chid);
        while (!g_ready) usleep(1000);
        usleep(10000);
        const int coid = ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
        g_pulse.reserve(n);
        for (int i = 0; i < n; ++i) {
            MsgSendPulse(coid, 201, _PULSE_CODE_MINAVAIL, static_cast<int>(static_cast<uint32_t>(ClockCycles())));
            if (i % 50 == 0) usleep(100);  // let other work run now and then
        }
        for (int w = 0; w < 200 && static_cast<int>(g_pulse.size()) < n; ++w) usleep(5000);
        pthread_detach(t);
        stats("pulse", std::vector<double>(g_pulse.begin(), g_pulse.begin() + std::min<size_t>(g_pulse.size(), n)), false);
    }
    // jitter
    {
        setup(250, 1);
        const int chid = ChannelCreate(0);
        const int self = ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
        sigevent ev{};
        SIGEV_PULSE_INIT(&ev, self, 250, _PULSE_CODE_MINAVAIL, 0);
        timer_t tid;
        timer_create(CLOCK_MONOTONIC, &ev, &tid);
        itimerspec its{};
        its.it_value.tv_nsec = 1000000;
        its.it_interval = its.it_value;
        timer_settime(tid, 0, &its, nullptr);
        std::vector<double> t;
        t.reserve(n);
        _pulse p{};
        for (int i = 0; i < n + 50; ++i) {
            MsgReceive(chid, &p, sizeof p, nullptr);
            if (i >= 50) t.push_back(us(ClockCycles()));
        }
        timer_delete(tid);
        // Which expiry each pulse belongs to: by time, not by count, because QNX doesn't
        // queue a second timer pulse while one is pending (it counts an overrun), so a
        // stall can drop pulses. Then fit t = a + b*k; the residuals are the jitter.
        std::vector<double> kk(t.size());
        for (size_t i = 0; i < t.size(); ++i) kk[i] = std::round((t[i] - t[0]) / 1000.0);
        const double m = static_cast<double>(t.size());
        double sk = 0, st = 0, skk = 0, skt = 0;
        for (size_t i = 0; i < t.size(); ++i) {
            const double x = kk[i], y = t[i] - t[0];
            sk += x; st += y; skk += x * x; skt += x * y;
        }
        const double b = (m * skt - sk * st) / (m * skk - sk * sk), a = (st - b * sk) / m;
        std::vector<double> res(t.size());
        double lo = 1e18;
        for (size_t i = 0; i < t.size(); ++i) {
            res[i] = (t[i] - t[0]) - (a + b * kk[i]);
            lo = std::min(lo, res[i]);
        }
        for (double &r : res) r -= lo;  // lateness against the earliest release
        stats("jitter", res, false);
        std::printf("\"period_us\":%.3f", b);
    }
    std::printf(",\"cpus\":%u}\n", _syspage_ptr->num_cpu);
    std::fflush(stdout);
    _exit(0);
}
