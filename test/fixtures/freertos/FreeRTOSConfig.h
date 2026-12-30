/* Small configuration for the test programs. VARIANT changes the layout of the kernel's records. */
#pragma once
#include <stdint.h>
extern uint32_t SystemCoreClock;
void assert_failed(void);
#define configCPU_CLOCK_HZ                      25000000
#define configTICK_RATE_HZ                      1000
#define configUSE_PREEMPTION                    1
#define configMAX_PRIORITIES                    6
#define configMINIMAL_STACK_SIZE                96
#define configTOTAL_HEAP_SIZE                   12000
#define configUSE_IDLE_HOOK                     0
#define configUSE_TICK_HOOK                     0
#define configUSE_16_BIT_TICKS                  0
#define configUSE_MUTEXES                       1
#define configUSE_TIMERS                        1
#define configTIMER_TASK_PRIORITY               5
#define configTIMER_QUEUE_LENGTH                4
#define configTIMER_TASK_STACK_DEPTH            128
#define configSUPPORT_DYNAMIC_ALLOCATION        1
#define configSUPPORT_STATIC_ALLOCATION         0
#define configKERNEL_INTERRUPT_PRIORITY         (7 << 5)
#define configMAX_SYSCALL_INTERRUPT_PRIORITY    (2 << 5)
#define INCLUDE_vTaskDelay                      1
#define INCLUDE_vTaskDelete                     1
#define INCLUDE_vTaskSuspend                    1
#define INCLUDE_xTaskGetSchedulerState          1
#define configASSERT(x)                         if (!(x)) assert_failed()
#define vPortSVCHandler    SVC_Handler
#define xPortPendSVHandler PendSV_Handler
#define xPortSysTickHandler SysTick_Handler
#if VARIANT == 0        /* like many STM32 projects */
#define configMAX_TASK_NAME_LEN                 16
#define configCHECK_FOR_STACK_OVERFLOW          0
#define INCLUDE_uxTaskGetStackHighWaterMark     1
#elif VARIANT == 1      /* old list layout, stack check on, short names */
#define configMAX_TASK_NAME_LEN                 8
#define configUSE_MINI_LIST_ITEM                0
#define configCHECK_FOR_STACK_OVERFLOW          2
#define configUSE_TRACE_FACILITY                1
#else                   /* integrity words in the lists, stacks not filled */
#define configMAX_TASK_NAME_LEN                 12
#define configUSE_LIST_DATA_INTEGRITY_CHECK_BYTES 1
#define configCHECK_FOR_STACK_OVERFLOW          0
#endif
