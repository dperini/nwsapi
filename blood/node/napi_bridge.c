#include <node_api.h>
#include <stdint.h>
#include <stdlib.h>

extern uint32_t nwsapi_blood_version(void);
extern uint64_t nwsapi_blood_tree_parse(const uint8_t *ptr, uint64_t len);
extern int64_t nwsapi_blood_select_count(const uint8_t *html_ptr, uint64_t html_len, const uint8_t *sel_ptr, uint64_t sel_len);
extern int64_t nwsapi_blood_stream_count(const uint8_t *html_ptr, uint64_t html_len, const uint8_t *sel_ptr, uint64_t sel_len);

static napi_value Version(napi_env env, napi_callback_info info) {
    (void)info;
    napi_value out;
    napi_create_uint32(env, nwsapi_blood_version(), &out);
    return out;
}

static napi_value SelectCount(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    size_t hlen = 0, slen = 0;
    napi_get_value_string_utf8(env, args[0], NULL, 0, &hlen);
    napi_get_value_string_utf8(env, args[1], NULL, 0, &slen);
    char *hbuf = (char *)malloc(hlen + 1);
    char *sbuf = (char *)malloc(slen + 1);
    napi_get_value_string_utf8(env, args[0], hbuf, hlen + 1, &hlen);
    napi_get_value_string_utf8(env, args[1], sbuf, slen + 1, &slen);
    int64_t count = nwsapi_blood_select_count((const uint8_t *)hbuf, (uint64_t)hlen, (const uint8_t *)sbuf, (uint64_t)slen);
    free(hbuf);
    free(sbuf);
    napi_value out;
    napi_create_int64(env, count, &out);
    return out;
}

static napi_value Init(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        { "version", NULL, Version, NULL, NULL, NULL, napi_default, NULL },
        { "selectCount", NULL, SelectCount, NULL, NULL, NULL, napi_default, NULL },
    };
    napi_define_properties(env, exports, 2, desc);
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
