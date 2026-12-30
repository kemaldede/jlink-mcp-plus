/* A real FreeRTOS program for the bug hunt tests. FAULT selects what goes wrong after about two seconds. */
#include "FreeRTOS.h"
#include "task.h"
#include "semphr.h"
#include "queue.h"
enum { HEALTHY, DEADLOCK, LOST_SIGNAL, STACK, ASSERT, STARVE };
#ifndef FAIL_AT
#define FAIL_AT 2000
#endif
uint32_t SystemCoreClock = 25000000;
static SemaphoreHandle_t mutexA, mutexB, dataReady; static QueueHandle_t samples;
volatile uint32_t sensor_loops, control_loops, logger_loops, comm_loops; volatile uint32_t sink;
void assert_failed(void) { taskDISABLE_INTERRUPTS(); for (;;) {} }
void vApplicationStackOverflowHook(TaskHandle_t t, char *n) { (void)t; (void)n; taskDISABLE_INTERRUPTS(); for (;;) {} }

/* Uses about 60 bytes of stack per level. */
__attribute__((noinline)) uint32_t deep(uint32_t n) { volatile uint32_t pad[8]; pad[n & 7] = n; return n ? deep(n - 1) + pad[n & 7] : pad[0]; }
static int failed(int kind) { return FAULT == kind && xTaskGetTickCount() > FAIL_AT; }

static void sensor(void *p) {
  uint32_t v = 0; (void)p;
  for (;;) {
    v++; sensor_loops++;
    xSemaphoreTake(mutexA, portMAX_DELAY);
    if (failed(DEADLOCK)) vTaskDelay(20);
    xSemaphoreTake(mutexB, portMAX_DELAY); sink = v; xSemaphoreGive(mutexB); xSemaphoreGive(mutexA);
    xQueueSend(samples, &v, 0);
    if (!failed(LOST_SIGNAL)) xSemaphoreGive(dataReady);
    vTaskDelay(10);
  }
}
static void control(void *p) {
  (void)p;
  for (;;) {
    control_loops++;
    if (failed(DEADLOCK)) { xSemaphoreTake(mutexB, portMAX_DELAY); vTaskDelay(20); xSemaphoreTake(mutexA, portMAX_DELAY); xSemaphoreGive(mutexA); xSemaphoreGive(mutexB); }
    if (failed(ASSERT)) configASSERT(sink == 0);
    if (failed(STARVE)) for (;;) sink++;
    vTaskDelay(7);
  }
}
static void logger(void *p) { (void)p; for (;;) { xSemaphoreTake(dataReady, portMAX_DELAY); logger_loops++; sink = logger_loops * 3; } }
static void comm(void *p) {
  uint32_t v; (void)p;
  for (;;) { if (xQueueReceive(samples, &v, pdMS_TO_TICKS(100))) { comm_loops++; sink = deep(failed(STACK) ? 6 + (xTaskGetTickCount() - FAIL_AT) / 400 : 2); } }
}
int main(void) {
  mutexA = xSemaphoreCreateMutex(); mutexB = xSemaphoreCreateMutex(); dataReady = xSemaphoreCreateBinary(); samples = xQueueCreate(5, 4);
  xTaskCreate(sensor, "sensor", 160, 0, 3, 0);
  xTaskCreate(control, "control", 160, 0, 4, 0);
  xTaskCreate(logger, "logger", 128, 0, 2, 0);
  xTaskCreate(comm, "comm", 192, 0, 1, 0);
  vTaskStartScheduler();
  for (;;) {}
}
extern uint32_t _sp, _sdata, _edata, _sidata, _sbss, _ebss;
void SVC_Handler(void); void PendSV_Handler(void); void SysTick_Handler(void);
void hard_fault(void) { for (;;) {} }
void stub(void) { for (;;) {} }
void reset(void) {
  uint32_t *s = &_sidata, *d = &_sdata; while (d < &_edata) *d++ = *s++;
  for (d = &_sbss; d < &_ebss;) *d++ = 0;
  *(volatile uint32_t *)0xE000ED88 |= 0xF << 20; __asm volatile("dsb\n isb");
  main(); for (;;) {}
}
__attribute__((section(".vectors"), used)) void *const vectors[] = {
  &_sp, reset, stub, hard_fault, hard_fault, hard_fault, hard_fault, 0, 0, 0, 0, SVC_Handler, stub, 0, PendSV_Handler, SysTick_Handler,
  stub, stub, stub, stub, stub, stub, stub, stub, stub, stub, stub, stub, stub, stub, stub, stub,
};
void *memcpy(void *d, const void *s, size_t n) { char *a = d; const char *b = s; while (n--) *a++ = *b++; return d; }
void *memset(void *d, int c, size_t n) { char *a = d; while (n--) *a++ = (char)c; return d; }
