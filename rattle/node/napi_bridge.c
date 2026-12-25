#include <stddef.h>
#include <stdint.h>

extern uint32_t nwsapi_rt_version(void);
extern size_t nwsapi_rt_select_count(const uint8_t *html_ptr, size_t html_len,
                                     const uint8_t *sel_ptr, size_t sel_len);
extern size_t nwsapi_rt_stream_count(const uint8_t *html_ptr, size_t html_len,
                                     const uint8_t *sel_ptr, size_t sel_len);
