#include <android/log.h>
#include <dlfcn.h>
#include <jni.h>
#include <pthread.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#define LOG_TAG "ArcSSHJNI"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

/*
 * Exact C-ABI symbols exported by cmd/arcssh-mobilecore -> pkg/mobilecore (libarcsshcore.so):
 *   char* ArcSSHStart(const char* dataDir, const char* masterKeyHex, const char* assetsDir);
 *   char* ArcSSHStop(void);
 *   int   ArcSSHActiveSessions(void);
 *   void  ArcSSHFreeString(char* ptr);
 */
typedef char *(*arcssh_start_fn)(const char *data_dir, const char *master_key_hex, const char *assets_dir);
typedef char *(*arcssh_stop_fn)(void);
typedef int (*arcssh_active_sessions_fn)(void);
typedef void (*arcssh_free_string_fn)(char *ptr);

typedef struct {
    void *handle;
    arcssh_start_fn start;
    arcssh_stop_fn stop;
    arcssh_active_sessions_fn active_sessions;
    arcssh_free_string_fn free_string;
} arcssh_core_api_t;

static pthread_mutex_t g_api_mutex = PTHREAD_MUTEX_INITIALIZER;
static arcssh_core_api_t g_api = {NULL, NULL, NULL, NULL, NULL};

static jstring make_error_json(JNIEnv *env, const char *message) {
    if (message == NULL) {
        message = "unknown native error";
    }
    size_t len = strlen(message);
    /* Worst-case expansion: every char escaped as \u00XX (6 bytes) + wrapper */
    size_t cap = len * 2 + 64;
    char *buf = (char *)malloc(cap);
    if (buf == NULL) {
        return (*env)->NewStringUTF(env, "{\"error\":\"native out of memory\"}");
    }

    size_t pos = 0;
    const char *prefix = "{\"error\":\"";
    memcpy(buf + pos, prefix, strlen(prefix));
    pos += strlen(prefix);

    for (size_t i = 0; i < len && pos + 8 < cap; i++) {
        unsigned char c = (unsigned char)message[i];
        switch (c) {
            case '"':
                buf[pos++] = '\\';
                buf[pos++] = '"';
                break;
            case '\\':
                buf[pos++] = '\\';
                buf[pos++] = '\\';
                break;
            case '\n':
                buf[pos++] = '\\';
                buf[pos++] = 'n';
                break;
            case '\r':
                buf[pos++] = '\\';
                buf[pos++] = 'r';
                break;
            case '\t':
                buf[pos++] = '\\';
                buf[pos++] = 't';
                break;
            default:
                if (c < 0x20) {
                    buf[pos++] = ' ';
                } else {
                    buf[pos++] = (char)c;
                }
                break;
        }
    }

    buf[pos++] = '"';
    buf[pos++] = '}';
    buf[pos] = '\0';

    jstring out = (*env)->NewStringUTF(env, buf);
    free(buf);
    return out;
}

static bool resolve_core_locked(char *err_buf, size_t err_cap) {
    if (g_api.handle != NULL &&
        g_api.start != NULL &&
        g_api.stop != NULL &&
        g_api.active_sessions != NULL &&
        g_api.free_string != NULL) {
        return true;
    }

    dlerror(); /* clear previous error */
    void *handle = dlopen("libarcsshcore.so", RTLD_NOW | RTLD_LOCAL);
    if (handle == NULL) {
        const char *err = dlerror();
        LOGE("dlopen(libarcsshcore.so) failed: %s", err ? err : "unknown");
        if (err_buf != NULL && err_cap > 0) {
            snprintf(err_buf, err_cap, "failed to load libarcsshcore.so: %s", err ? err : "library not bundled");
        }
        return false;
    }

    arcssh_start_fn fn_start = (arcssh_start_fn)dlsym(handle, "ArcSSHStart");
    arcssh_stop_fn fn_stop = (arcssh_stop_fn)dlsym(handle, "ArcSSHStop");
    arcssh_active_sessions_fn fn_active = (arcssh_active_sessions_fn)dlsym(handle, "ArcSSHActiveSessions");
    arcssh_free_string_fn fn_free = (arcssh_free_string_fn)dlsym(handle, "ArcSSHFreeString");

    if (fn_start == NULL || fn_stop == NULL || fn_active == NULL || fn_free == NULL) {
        const char *missing =
            fn_start == NULL ? "ArcSSHStart" :
            fn_stop == NULL ? "ArcSSHStop" :
            fn_active == NULL ? "ArcSSHActiveSessions" :
            "ArcSSHFreeString";
        LOGE("dlsym failed: missing symbol %s in libarcsshcore.so", missing);
        if (err_buf != NULL && err_cap > 0) {
            snprintf(err_buf, err_cap, "libarcsshcore.so missing required symbol: %s", missing);
        }
        dlclose(handle);
        return false;
    }

    g_api.handle = handle;
    g_api.start = fn_start;
    g_api.stop = fn_stop;
    g_api.active_sessions = fn_active;
    g_api.free_string = fn_free;
    LOGI("libarcsshcore.so loaded and all 4 symbols bound");
    return true;
}

static bool get_core_api(arcssh_core_api_t *out, bool load_if_needed, char *err_buf, size_t err_cap) {
    pthread_mutex_lock(&g_api_mutex);
    bool ok = false;
    if (g_api.handle != NULL) {
        ok = true;
    } else if (load_if_needed) {
        ok = resolve_core_locked(err_buf, err_cap);
    }
    if (ok && out != NULL) {
        *out = g_api;
    }
    pthread_mutex_unlock(&g_api_mutex);
    return ok;
}

JNIEXPORT jboolean JNICALL
Java_com_arcssh_mobile_CoreNative_nativeIsLibraryAvailable(JNIEnv *env, jobject thiz) {
    (void)env;
    (void)thiz;
    arcssh_core_api_t api;
    return get_core_api(&api, true, NULL, 0) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jstring JNICALL
Java_com_arcssh_mobile_CoreNative_nativeStart(
    JNIEnv *env,
    jobject thiz,
    jstring j_data_dir,
    jstring j_master_key_hex,
    jstring j_assets_dir
) {
    (void)thiz;
    if (j_data_dir == NULL || j_master_key_hex == NULL) {
        return make_error_json(env, "dataDir and masterKeyHex must not be null");
    }

    char err_buf[256] = {0};
    arcssh_core_api_t api;
    if (!get_core_api(&api, true, err_buf, sizeof(err_buf))) {
        return make_error_json(env, err_buf);
    }

    const char *c_data_dir = (*env)->GetStringUTFChars(env, j_data_dir, NULL);
    if (c_data_dir == NULL) {
        return make_error_json(env, "failed to read dataDir UTF-8 string");
    }

    const char *c_master_key = (*env)->GetStringUTFChars(env, j_master_key_hex, NULL);
    if (c_master_key == NULL) {
        (*env)->ReleaseStringUTFChars(env, j_data_dir, c_data_dir);
        return make_error_json(env, "failed to read masterKeyHex UTF-8 string");
    }

    const char *c_assets_dir = NULL;
    if (j_assets_dir != NULL) {
        c_assets_dir = (*env)->GetStringUTFChars(env, j_assets_dir, NULL);
        if (c_assets_dir == NULL) {
            (*env)->ReleaseStringUTFChars(env, j_master_key_hex, c_master_key);
            (*env)->ReleaseStringUTFChars(env, j_data_dir, c_data_dir);
            return make_error_json(env, "failed to read assetsDir UTF-8 string");
        }
    }

    char *raw_result = api.start(c_data_dir, c_master_key, c_assets_dir != NULL ? c_assets_dir : "");

    if (j_assets_dir != NULL && c_assets_dir != NULL) {
        (*env)->ReleaseStringUTFChars(env, j_assets_dir, c_assets_dir);
    }
    (*env)->ReleaseStringUTFChars(env, j_master_key_hex, c_master_key);
    (*env)->ReleaseStringUTFChars(env, j_data_dir, c_data_dir);

    if (raw_result == NULL) {
        return make_error_json(env, "ArcSSHStart returned null");
    }

    jstring j_result = (*env)->NewStringUTF(env, raw_result);
    api.free_string(raw_result);
    return j_result;
}

JNIEXPORT jstring JNICALL
Java_com_arcssh_mobile_CoreNative_nativeStop(JNIEnv *env, jobject thiz) {
    (void)thiz;
    arcssh_core_api_t api;
    if (!get_core_api(&api, false, NULL, 0)) {
        return (*env)->NewStringUTF(env, "");
    }

    char *raw_result = api.stop();
    if (raw_result == NULL) {
        return (*env)->NewStringUTF(env, "");
    }

    jstring j_result = (*env)->NewStringUTF(env, raw_result);
    api.free_string(raw_result);
    return j_result;
}

JNIEXPORT jint JNICALL
Java_com_arcssh_mobile_CoreNative_nativeActiveSessions(JNIEnv *env, jobject thiz) {
    (void)env;
    (void)thiz;
    arcssh_core_api_t api;
    if (!get_core_api(&api, false, NULL, 0)) {
        return 0;
    }

    int count = api.active_sessions();
    return count > 0 ? (jint)count : 0;
}
