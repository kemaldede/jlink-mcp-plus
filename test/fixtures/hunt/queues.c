/* Small bare-metal program for the firmware analysis tests. Each part is one
 * pattern the analysis must report, or must stay quiet about. Build: build.sh */
#include <stdint.h>
#define UART (*(volatile uint8_t *)0x40004404u)
#define OUT  (*(volatile uint32_t *)0x40010800u)
#define NVIC_ICER1 (*(volatile uint32_t *)0xE000E184u)
#define NVIC_ISER1 (*(volatile uint32_t *)0xE000E104u)

/* 1: the bug. A count changed on both sides without protection. */
volatile uint8_t bad_count, bad_in, bad_out, bad_buf[40];
/* 2: the same, but correct: interrupts are off around the change. */
volatile uint8_t safe_count, safe_in, safe_out, safe_buf[24];
/* 3: a queue in a struct, used through a pointer, with a power-of-two size. */
struct ring { volatile uint16_t in, out, count; volatile uint8_t data[64]; };
struct ring shared_ring;
/* 4: protected by switching off one interrupt in the NVIC. */
volatile uint32_t nvic_count;
/* 5: atomic (LDREX/STREX). */
volatile uint32_t atomic_count;
/* 6: two flags in one variable. */
volatile uint32_t flags;
/* 7: modulo length. */
volatile uint32_t mod_count, mod_in, mod_out; volatile uint8_t mod_buf[48];
/* 8: signs of life. */
volatile uint32_t ticks, main_loops, task_loops;
/* 9: a count in a callback that is only reachable through a pointer. */
volatile uint32_t task_count;

__attribute__((noinline)) void put(struct ring *r, uint8_t c) {
  if (r->count < 64) { r->data[r->in] = c; r->in = (r->in + 1) & 63; r->count++; }
}
__attribute__((noinline)) int get(struct ring *r, uint8_t *c) {
  if (!r->count) return 0;
  r->count--; *c = r->data[r->out]; r->out = (r->out + 1) & 63; return 1;
}
void isr_bad(void)  { if (bad_count < 40) { bad_buf[bad_in++] = UART; if (bad_in >= 40) bad_in = 0; bad_count++; } }
void isr_safe(void) { if (safe_count < 24) { safe_buf[safe_in++] = UART; if (safe_in >= 24) safe_in = 0; safe_count++; } }
void isr_ring(void) { put(&shared_ring, UART); }
void isr_misc(void) {
  nvic_count++; flags |= 1; task_count++;
#ifndef M0 /* Cortex-M0 has no LDREX */
  __atomic_fetch_add(&atomic_count, 1, __ATOMIC_RELAXED);
#endif
  if (mod_count < 48) { mod_buf[mod_in] = UART; mod_in = (mod_in + 1) % 48; mod_count++; }
}
void isr_tick(void) { ticks++; }
void stub(void) { for (;;) {} }

__attribute__((noinline)) static void lock(void)   { __asm volatile("cpsid i" ::: "memory"); }
__attribute__((noinline)) static void unlock(void) { __asm volatile("cpsie i" ::: "memory"); }
__attribute__((noinline)) int bad_get(uint8_t *c) {
  if (!bad_count) return 0;
  bad_count--; *c = bad_buf[bad_out++]; if (bad_out >= 40) bad_out = 0; return 1;
}
__attribute__((noinline)) int safe_get(uint8_t *c) {
  if (!safe_count) return 0;
  lock(); safe_count--; unlock();
  *c = safe_buf[safe_out++]; if (safe_out >= 24) safe_out = 0; return 1;
}
void task(void) { for (;;) { task_loops++; if (task_count) task_count--; } }
void (*volatile started)(void);
__attribute__((noinline)) void start(void (*f)(void)) { started = f; }

int main(void) {
  uint8_t c; uint32_t state = 0;
  start(task);
  for (;;) {
    main_loops++;
    switch (state) {   /* a jump table */
      case 0: if (bad_get(&c)) OUT = c; break;
      case 1: if (safe_get(&c)) OUT = c + 1; break;
      case 2: if (get(&shared_ring, &c)) OUT = c + 2; break;
      case 3: NVIC_ICER1 = 8; nvic_count--; NVIC_ISER1 = 8; break;
#ifndef M0
      case 4: __atomic_fetch_sub(&atomic_count, 1, __ATOMIC_RELAXED); break;
#else
      case 4: OUT = 4; break;
#endif
      case 5: flags &= ~2u; break;
      case 6: if (mod_count) { mod_count--; OUT = mod_buf[mod_out]; mod_out = (mod_out + 1) % 48; } break;
      case 7: OUT = 7; break;
    }
    state = (state + 1) & 7;
  }
}
extern uint32_t _sp;
void reset(void) { main(); for (;;) {} }
__attribute__((section(".vectors"), used)) void *const vectors[] = {
  &_sp, reset, stub, stub, stub, stub, stub, 0, 0, 0, 0, stub, stub, 0, stub, isr_tick,
  stub, stub, stub, stub, stub, stub, stub, stub, isr_bad, isr_safe, isr_ring, isr_misc, stub, stub, stub, stub,
};
