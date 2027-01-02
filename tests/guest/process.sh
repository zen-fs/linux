#!/bin/sh
# SPDX-License-Identifier: LGPL-3.0-or-later
# Build `process.wasm` out of `process.c`. This needs clang, lld, and `wasm-opt` from Binaryen.
set -e
cd "$(dirname "$0")"

# Exporting the table keeps `wasm-opt` from removing signal handlers, which nothing in the program calls.
clang --target=wasm32 -O1 -nostdlib -matomics -mbulk-memory -Wl,--shared-memory,--max-memory=16777216,--export-memory,--export-table process.c -o process.wasm
${WASM_OPT:-wasm-opt} --enable-threads --enable-bulk-memory --enable-mutable-globals --enable-sign-ext process.wasm \
	--asyncify --pass-arg=asyncify-imports@wali.SYS_fork,wali.SYS_vfork,wali.SYS_clone,wali.SYS_clone3,wali.sigsetjmp -Oz --strip-debug --strip-producers -o process.wasm
