/* Copyright (C) 2026 RDD Software Inc.
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * wasm_compat.c — stub for a libc symbol Emscripten declares but doesn't
 * implement, so libwinpr links to wasm. Not on the decode path.
 */
#include <string.h>
#include <sys/sysinfo.h>

/* winpr/sysinfo.c: <sys/sysinfo.h> declares sysinfo() but Emscripten's
 * libc provides no implementation. Report failure so winpr falls back. */
int sysinfo(struct sysinfo* info)
{
	if (info)
		memset(info, 0, sizeof(*info));
	return -1;
}
