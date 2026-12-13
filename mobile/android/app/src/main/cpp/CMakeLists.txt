cmake_minimum_required(VERSION 3.22.1)
project(arcssh_jni LANGUAGES C)

add_library(arcssh_jni SHARED
    arcssh_jni.c
)

target_compile_options(arcssh_jni PRIVATE
    -Wall
    -Wextra
    -Werror=implicit-function-declaration
    -fvisibility=hidden
)

# Enforce Android 15+ 16 KB ELF LOAD segment alignment
target_link_options(arcssh_jni PRIVATE
    "-Wl,-z,max-page-size=16384"
    "-Wl,-z,common-page-size=16384"
)

find_library(log-lib log)

target_link_libraries(arcssh_jni
    ${log-lib}
    dl
)
