// SPDX-License-Identifier: Apache-2.0
// QNX Composer Studio runtime: the C interface (qcs_c.h), implemented on the C++
// runtime so C and C++ components publish and measure exactly the same way.
// Built by the generated Makefile and linked into each C component.
#include "qcs_runtime.h"

#include <cstdarg>
#include <new>

#include "qcs_c.h"

static_assert(sizeof(qcs_msg_t) == sizeof(qcs::Msg), "qcs_msg_t must match qcs::Msg");
static_assert(sizeof(qcs_reply_t) == sizeof(qcs::Reply), "qcs_reply_t must match qcs::Reply");
static_assert(sizeof(qcs_tune_t) == sizeof(qcs::Tune), "qcs_tune_t must match qcs::Tune");

namespace {
alignas(qcs::Component) unsigned char g_storage[sizeof(qcs::Component)];
qcs::Component *g = nullptr;  // one component per process
qcs::Component &C() { return *g; }
}  // namespace

extern "C" {

void qcs_init(const char *name) {
    if (!g) g = new (g_storage) qcs::Component(name);
}
void qcs_configured(int prio, int policy, uint32_t runmask, uint32_t period_us, uint32_t deadline_us, uint32_t work_us) {
    C().configured(prio, policy, runmask, period_us, deadline_us, work_us);
}
void qcs_channel(int chid) { C().channel(chid); }
void qcs_use_timer(timer_t tid) { C().use_timer(tid); }
void qcs_load_config(int prio, uint32_t duty_pct, uint32_t runmask) { C().load_config(prio, duty_pct, runmask); }
void qcs_reply_config(uint32_t us) { C().reply_config(us); }

void qcs_tick_begin(void) { C().tick_begin(); }
void qcs_tick_end(void) { C().tick_end(); }
uint32_t qcs_work_us(void) { return C().work_us(); }
uint32_t qcs_reply_work_us(void) { return C().reply_work_us(); }

int qcs_open_peer(const char *name) { return qcs::open_peer(name); }
int qcs_send(int coid, const char *peer, const void *data, size_t len, qcs_reply_t *reply) {
    return C().send(coid, peer, data, len, reinterpret_cast<qcs::Reply *>(reply));
}
void qcs_sent_pulse(const char *to) { C().sent_pulse(to); }
void qcs_got_message(void) { C().got_message(); }
void qcs_replied(void) { C().replied(); }
void qcs_got_pulse(void) { C().got_pulse(); }
uint64_t qcs_worker_got_message(void) { return C().worker_got_message(); }
void qcs_worker_replied(uint64_t t0) { C().worker_replied(t0); }
void qcs_worker_got_pulse(void) { C().worker_got_pulse(); }
void qcs_stats_lock(void) { C().stats_lock().lock(); }
void qcs_stats_unlock(void) { C().stats_lock().unlock(); }

pthread_mutex_t *qcs_shared_mutex(const char *path, void (*init)(pthread_mutexattr_t *attr)) {
    return qcs::shared_mutex(path, [init](pthread_mutexattr_t &a) { init(&a); });
}
uint64_t qcs_lock_begin(int i, const char *mutex) { return C().lock_begin(i, mutex); }
void qcs_locked(int i, uint64_t t0) { C().locked(i, t0); }
void qcs_unlocked(int i) { C().unlocked(i); }

int qcs_tune_pending(qcs_tune_t *t) { return C().tune_pending(*reinterpret_cast<qcs::Tune *>(t)) ? 1 : 0; }
void qcs_tuned(const qcs_tune_t *t, const char *err) { C().tuned(*reinterpret_cast<const qcs::Tune *>(t), err); }
int qcs_load_prio(void) { return C().load_prio(); }
uint32_t qcs_load_duty(void) { return C().load_duty(); }
uint32_t qcs_load_mask(void) { return C().load_mask(); }
uint32_t qcs_load_gen(void) { return C().load_gen(); }

void qcs_set_value_label(double v, const char *label) { C().set_value(v, label); }
double qcs_value(void) { return C().value(); }
void qcs_log(uint32_t level, const char *fmt, ...) {
    char text[96];
    va_list ap;
    va_start(ap, fmt);
    std::vsnprintf(text, sizeof text, fmt, ap);
    va_end(ap);
    C().log(level, "%s", text);
}
void qcs_busy_us(uint32_t us) { qcs::busy_us(us); }
void qcs_busy_wall_us(uint32_t us) { qcs::busy_wall_us(us); }
uint64_t qcs_cpu_ns(void) { return qcs::cpu_ns(); }

}  // extern "C"
