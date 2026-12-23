#!/bin/bash
# Builds the rjs main module into dist/: rjs-runtime.js + .wasm, or, when the
# compiler is the threaded one (EM_FORGE_THREADS=1, set by the activation of
# emscripten-mt), rjs-runtime.mt.js + .wasm. Copies the loader next to it.
#
# PREFIX: the wasm environment with r-base of the same flavor.
set -eu
cd "$(dirname "$0")"

name=rjs-runtime
flags=""
if [[ "${EM_FORGE_THREADS:-0}" == "1" ]]; then
    name=rjs-runtime.mt
    # Thread workers that exist before R starts: a new worker only comes to
    # life when its creator returns to the event loop, and R waiting for a
    # thread never does. More threads than the pool has fail, not hang.
    flags="-pthread -sPTHREAD_POOL_SIZE=Module.pthreadPoolSize??8 -sPTHREAD_POOL_SIZE_STRICT=2"
fi

mkdir -p dist
# The flags of R's own main module (lib/R/etc/Makeconf, MAIN_LDFLAGS): wasm
# exceptions and wasm longjmp, as libR.so and every R package are built.
emcc src/rjs.c -o dist/$name.js \
    -O2 -fPIC -fwasm-exceptions -sSUPPORT_LONGJMP=wasm \
    -I"$PREFIX/lib/R/include" -L"$PREFIX/lib/R/lib" -lR -lRblas \
    -sMAIN_MODULE=1 -sERROR_ON_UNDEFINED_SYMBOLS=0 -lc++ -lc++abi \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node \
    -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=5MB -sFORCE_FILESYSTEM=1 \
    -sEXPORTED_RUNTIME_METHODS=FS,ENV,stringToNewUTF8,LDSO,promiseMap,wasmExports,addRunDependency,removeRunDependency \
    --embed-file src/rjs.R@/rjs/rjs.R \
    $flags

cp src/rjs.js src/install.js dist/
