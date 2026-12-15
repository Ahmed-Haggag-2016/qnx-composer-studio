/* SPDX-License-Identifier: Apache-2.0
 * QNX Composer Studio runtime, C interface.
 *
 * Generated C components include this header. It offers the same services as
 * qcs_runtime.h (live statistics for qcs_monitor, live tuning, timing helpers,
 * logging, shared mutexes), as plain C functions. They're implemented once, in
 * qcs_c.cpp on top of the C++ runtime, so C and C++ components are measured the same
 * way. Every QNX call that configures a component is still written out in the
 * generated file itself.
 */
#ifndef QCS_C_H
#define QCS_C_H

#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>
#include <sys/syspage.h>
#include <time.h>
#include <unistd.h>

#define QCS_PULSE_TICK (_PULSE_CODE_MINAVAIL)      /* the component's own timer */
#define QCS_PULSE_USER (_PULSE_CODE_MINAVAIL + 1)  /* a pulse from another component */
#define QCS_PULSE_TUNE (_PULSE_CODE_MINAVAIL + 2)  /* qcs_monitor: new live settings */
#define QCS_MSG_TYPE (_IO_MAX + 0x51)              /* a message from another component */
#define QCS_MIN(a, b) ((a) < (b) ? (a) : (b))

typedef struct {        /* what components send each other (same layout as qcs::Msg) */
    uint16_t type;      /* QCS_MSG_TYPE */
    uint16_t len;       /* payload bytes used */
    uint32_t seq;
    uint64_t sent_cycles;
    char payload[240];
} qcs_msg_t;

typedef struct {        /* the reply (same layout as qcs::Reply) */
    int32_t status;
    uint32_t seq;
    double value;
} qcs_reply_t;

typedef struct {        /* live settings from qcs_monitor (same layout as qcs::Tune) */
    uint32_t gen;
    int32_t prio, policy;
    uint32_t runmask;
    uint32_t period_us, work_us, deadline_us, reply_work_us;
    int32_t load_prio;
    uint32_t load_duty_pct;
} qcs_tune_t;

#ifdef __cplusplus
extern "C" {
#endif

/* Set up: statistics in /dev/shmem/qcs_<name>. Call first in main(). */
void qcs_init(const char *name);
void qcs_configured(int prio, int policy, uint32_t runmask, uint32_t period_us, uint32_t deadline_us, uint32_t work_us);
void qcs_channel(int chid);
void qcs_use_timer(timer_t tid);
void qcs_load_config(int prio, uint32_t duty_pct, uint32_t runmask);
void qcs_reply_config(uint32_t us);

/* Every period. */
void qcs_tick_begin(void);
void qcs_tick_end(void);
uint32_t qcs_work_us(void);
uint32_t qcs_reply_work_us(void);

/* Messages and pulses. */
int qcs_open_peer(const char *name);
int qcs_send(int coid, const char *peer, const void *data, size_t len, qcs_reply_t *reply);
void qcs_sent_pulse(const char *to);
void qcs_got_message(void);
void qcs_replied(void);
void qcs_got_pulse(void);
uint64_t qcs_worker_got_message(void);   /* worker pools */
void qcs_worker_replied(uint64_t t0);
void qcs_worker_got_pulse(void);
void qcs_stats_lock(void);
void qcs_stats_unlock(void);

/* Mutexes: one in shared memory, created by the first user with init(attr). */
pthread_mutex_t *qcs_shared_mutex(const char *path, void (*init)(pthread_mutexattr_t *attr));
uint64_t qcs_lock_begin(int i, const char *mutex);
void qcs_locked(int i, uint64_t t0);
void qcs_unlocked(int i);

/* Live tuning. */
int qcs_tune_pending(qcs_tune_t *t);
void qcs_tuned(const qcs_tune_t *t, const char *err);
int qcs_load_prio(void);
uint32_t qcs_load_duty(void);
uint32_t qcs_load_mask(void);
uint32_t qcs_load_gen(void);

/* Values, logging, work. */
void qcs_set_value_label(double v, const char *label);
double qcs_value(void);
void qcs_log(uint32_t level, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
void qcs_busy_us(uint32_t us);        /* CPU time */
void qcs_busy_wall_us(uint32_t us);   /* wall time (CPU load threads) */
uint64_t qcs_cpu_ns(void);

#ifdef __cplusplus
}
#endif

/* qcs_set_value(v) or qcs_set_value(v, "label"), like comp.set_value() in C++. */
#define QCS_SV_PICK(_1, _2, NAME, ...) NAME
#define qcs_set_value(...) QCS_SV_PICK(__VA_ARGS__, qcs_set_value_label, qcs_set_value_1, x)(__VA_ARGS__)
static inline void qcs_set_value_1(double v) { qcs_set_value_label(v, NULL); }

#endif
