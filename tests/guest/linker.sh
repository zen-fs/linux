#!/bin/sh
# SPDX-License-Identifier: LGPL-3.0-or-later
# Build `linker.wasm` and `library.wasm` out of `linker.c`. This needs clang, lld, and `wasm-opt` from Binaryen.
set -e
cd "$(dirname "$0")"
object=$(mktemp)
trap 'rm "$object"' EXIT

# build <name> [clang option]...
build() {
	name=$1.wasm
	shift
	clang --target=wasm32 -O1 -fPIC -nostdlib -matomics -mbulk-memory "$@" -c linker.c -o "$object"
	wasm-ld -shared --no-entry --shared-memory --import-memory --max-memory=2147483648 --export-dynamic -Bsymbolic --unresolved-symbols=import-dynamic "$object" -o "$name"
	${WASM_OPT:-wasm-opt} --enable-threads --enable-bulk-memory --enable-mutable-globals --enable-sign-ext "$name" \
		--asyncify --pass-arg=asyncify-import-globals --pass-arg=asyncify-imports@wali.SYS_fork -Oz --strip-debug --strip-producers -o "$name"
}

build linker
build library -DLIBRARY
