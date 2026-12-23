#!/bin/bash
set -eux

# the repository's build.sh: dist/rjs.js and dist/rjs-runtime[.mt].{js,wasm},
# linked against the R in $PREFIX (threads: from the compiler, EM_FORGE_THREADS)
bash build.sh

# as pyjs: the runtime of a main module lives in lib_js/<name>
mkdir -p "$PREFIX/lib_js/rjs"
cp dist/rjs.js dist/install.js dist/rjs-runtime* "$PREFIX/lib_js/rjs/"
# Not in the package yet: mambajs.js + unpack.wasm (`pixi run mambajs`, from
# npm), which R.install loads when it is called.
