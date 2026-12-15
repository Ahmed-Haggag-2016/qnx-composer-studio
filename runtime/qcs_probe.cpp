// SPDX-License-Identifier: Apache-2.0
// qcs_probe: tries one thing a component could do and reports whether QNX allowed it.
// The Studio runs it with a component's security type and user, after booting the
// image that enforces the generated policy:
//
//     on -T qcs_adas_t -u 304:304 ./qcs_probe connect actuator
//
//   connect <name>   name_open(): connect to another component's channel
//   prio <n>         pthread_setschedparam(SCHED_FIFO, n)
//   attach <name>    name_attach(): register a service name
//
// Prints "ALLOWED" or "DENIED <reason>" and exits 0 or 1.
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <pthread.h>
#include <sched.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>

static int report(int err) {
    if (err == 0) {
        std::printf("ALLOWED\n");
        return 0;
    }
    std::printf("DENIED %s\n", std::strerror(err));
    return 1;
}

int main(int argc, char **argv) {
    if (argc != 3) {
        std::fprintf(stderr, "usage: qcs_probe connect|prio|attach <arg>\n");
        return 2;
    }
    const char *what = argv[1], *arg = argv[2];
    if (std::strcmp(what, "connect") == 0) {
        int coid = name_open(arg, 0);
        if (coid == -1) return report(errno);
        name_close(coid);
        return report(0);
    }
    if (std::strcmp(what, "prio") == 0) {
        sched_param sp{};
        sp.sched_priority = std::atoi(arg);
        return report(pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp));
    }
    if (std::strcmp(what, "attach") == 0) {
        name_attach_t *a = name_attach(nullptr, arg, 0);
        if (!a) return report(errno);
        name_detach(a, 0);
        return report(0);
    }
    std::fprintf(stderr, "unknown probe '%s'\n", what);
    return 2;
}
