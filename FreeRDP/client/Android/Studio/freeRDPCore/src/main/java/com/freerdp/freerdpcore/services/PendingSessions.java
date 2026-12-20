/*
   DesktopArk: in-memory handoff of a connection to SessionActivity.

   The DesktopArk launcher builds a BookmarkBase (target + credentials) in this
   process and starts SessionActivity with only an opaque one-time ticket. The
   bookmark itself never goes into an Intent, the bookmark database or disk, so
   the password lives in memory until the session consumes it.

   Licensed under the Apache License, Version 2.0 (same as the rest of aFreeRDP).
*/

package com.freerdp.freerdpcore.services;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import com.freerdp.freerdpcore.domain.BookmarkBase;

import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

public final class PendingSessions
{
	private static final Map<String, BookmarkBase> pending = new HashMap<>();

	private PendingSessions()
	{
	}

	/** Park a bookmark; returns the one-time ticket to put in the Intent. */
	@NonNull public static synchronized String put(@NonNull BookmarkBase bookmark)
	{
		String ticket = UUID.randomUUID().toString();
		pending.put(ticket, bookmark);
		return ticket;
	}

	/** Claim a parked bookmark. A ticket works exactly once. */
	@Nullable public static synchronized BookmarkBase take(@Nullable String ticket)
	{
		if (ticket == null)
			return null;
		return pending.remove(ticket);
	}

	/** True while a launch is parked but SessionActivity hasn't claimed it yet. */
	public static synchronized boolean hasPending()
	{
		return !pending.isEmpty();
	}

	/** Drop anything unclaimed (e.g. the launcher is ending all sessions). */
	public static synchronized void clear()
	{
		pending.clear();
	}
}
