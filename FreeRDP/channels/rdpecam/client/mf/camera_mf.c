/**
 * FreeRDP: A Remote Desktop Protocol Implementation
 * MS-RDPECAM Implementation, Media Foundation (Windows) Interface
 *
 * Copyright 2026 RDD Software Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * ----------------------------------------------------------------------------
 * Windows camera-capture HAL for the [MS-RDPECAM] redirection channel, built on
 * Media Foundation. This is the Windows sibling of the Linux `v4l` subsystem and
 * implements the exact same `ICamHal` interface (see ../camera.h). The channel
 * core (camera_device_*.c) and the shared H.264 encoder (../encoding.c) are
 * untouched and platform-agnostic — this file only provides device enumeration
 * and raw-frame capture.
 *
 * COM-in-C: COBJMACROS gives us `IMFxxx_Method(This, ...)` helpers (the MSDN C
 * idiom), so the code reads almost like C++ without a C++ translation unit.
 *
 * Threading: every MF object's lifetime is confined to a single capture thread
 * (created, used, and torn down there). The channel-side methods (Enumerate,
 * GetMediaTypeDescriptions) build short-lived MF objects within the call. This
 * sidesteps all cross-thread COM apartment concerns.
 *
 * deviceId: MF symbolic links are far longer than the 32-byte CameraDevice
 * deviceId (which doubles as the DVC sub-channel name), so we hand out short
 * synthetic ids ("mf-cam-0", ...) and keep an internal id -> symbolic-link map.
 */

#define COBJMACROS

// windows.h must come first: the Media Foundation headers use Win32 types and
// CoInitializeEx/CoTaskMemFree (objbase.h, pulled in by windows.h). WinPR is
// designed to coexist with windows.h on Win32, so this ordering is safe.
#include <windows.h>

#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <mferror.h>

#include <winpr/assert.h>
#include <winpr/synch.h>
#include <winpr/string.h>
#include <winpr/wlog.h>

#include "../camera.h"

#define TAG CHANNELS_TAG("rdpecam-mf.client")

#define CAM_MF_FRAMERATE_NUMERATOR_DEFAULT 30
#define CAM_MF_FRAMERATE_DENOMINATOR_DEFAULT 1

/* Cap the camera resolution we offer the server. A real (uncovered) webcam scene
 * at 720p+ overruns the WSS tunnel; VGA keeps the transcoded H.264 bitrate
 * (height-based) small enough to fit. */
#define CAM_MF_MAX_WIDTH 640
#define CAM_MF_MAX_HEIGHT 480

/* Per-device record built during Enumerate: maps our short synthetic id to the
 * MF symbolic link (the stable, re-openable device path) + friendly name. */
typedef struct
{
	char deviceId[32];
	WCHAR* symbolicLink;
	char* friendlyName;
} CamMfDevice;

/* Persistent per-device capture stream (mirrors the v4l backend's CamV4lStream).
 * The device (source+reader) is opened on the CHANNEL thread in StartStream and
 * released in StopStream; the capture thread only READS from the open reader. This
 * keeps open/close serialized with start/stop — no async open-while-stopping race. */
typedef struct
{
	CRITICAL_SECTION lock;

	/* members used to call the sample callback */
	CameraDevice* dev;
	size_t streamIndex;
	ICamHalSampleCapturedCallback sampleCallback;

	BOOL streaming;
	WCHAR* symbolicLink;             /* owned copy, freed on stream free */
	CAM_MEDIA_TYPE_DESCRIPTION mediaType; /* the negotiated type to capture in */
	IMFMediaSource* source;          /* open device — opened in start, released in stop */
	IMFSourceReader* reader;         /* the capture thread reads from this (read-only)  */
	HANDLE captureThread;
} CamMfStream;

typedef struct
{
	ICamHal iHal;

	/* The channel (DVC) thread is put into the process MTA once, on the first device
	 * open, and intentionally never uninitialized — it lives for the session and must
	 * keep the MTA alive so a reader stays valid across capture-thread restarts. */
	BOOL comReady;
	wHashTable* devices; /* Index: deviceId (char*), Value: CamMfDevice* (id -> symlink map) */
	wHashTable* streams; /* Index: deviceId (char*), Value: CamMfStream*                     */
} CamMfHal;

static void cam_mf_stream_free(void* obj);
static CAM_ERROR_CODE cam_mf_stream_stop(CamMfStream* stream);
static void cam_mf_stream_close_device(CamMfStream* stream);

/* --------------------------------------------------------------------------
 * Format mapping (CAM_MEDIA_FORMAT <-> Media Foundation subtype GUID)
 * -------------------------------------------------------------------------- */

/**
 * @return TRUE and fills *out with the MF subtype GUID, or FALSE if unsupported
 */
static BOOL ecamToMfSubtype(CAM_MEDIA_FORMAT ecamFormat, GUID* out)
{
	switch (ecamFormat)
	{
		case CAM_MEDIA_FORMAT_H264:
			*out = MFVideoFormat_H264;
			return TRUE;
		case CAM_MEDIA_FORMAT_MJPG:
			*out = MFVideoFormat_MJPG;
			return TRUE;
		case CAM_MEDIA_FORMAT_YUY2:
			*out = MFVideoFormat_YUY2;
			return TRUE;
		case CAM_MEDIA_FORMAT_NV12:
			*out = MFVideoFormat_NV12;
			return TRUE;
		case CAM_MEDIA_FORMAT_I420:
			*out = MFVideoFormat_I420;
			return TRUE;
		case CAM_MEDIA_FORMAT_RGB24:
			*out = MFVideoFormat_RGB24;
			return TRUE;
		case CAM_MEDIA_FORMAT_RGB32:
			*out = MFVideoFormat_RGB32;
			return TRUE;
		default:
			WLog_ERR(TAG, "Unsupported CAM_MEDIA_FORMAT %u", ecamFormat);
			return FALSE;
	}
}

/* --------------------------------------------------------------------------
 * Small helpers
 * -------------------------------------------------------------------------- */

/* CoInitialize this thread (MTA). On success *pNeedUninit tells the caller to
 * balance with CoUninitialize. RPC_E_CHANGED_MODE (thread already STA) is
 * tolerated — we proceed and do not unbalance the existing apartment. */
static HRESULT cam_mf_co_init(BOOL* pNeedUninit)
{
	const HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
	*pNeedUninit = SUCCEEDED(hr); /* S_OK or S_FALSE both need balancing */
	if (hr == RPC_E_CHANGED_MODE)
		return S_OK; /* usable, just don't CoUninitialize */
	return hr;
}

static WCHAR* cam_mf_wcsdup(const WCHAR* src)
{
	if (!src)
		return NULL;
	const size_t len = wcslen(src) + 1;
	WCHAR* dst = (WCHAR*)calloc(len, sizeof(WCHAR));
	if (dst)
		memcpy(dst, src, len * sizeof(WCHAR));
	return dst;
}

/* --------------------------------------------------------------------------
 * Device map (id <-> symbolic link), rebuilt on each Enumerate
 * -------------------------------------------------------------------------- */

static void cam_mf_device_free(void* obj)
{
	CamMfDevice* dev = (CamMfDevice*)obj;
	if (!dev)
		return;
	free(dev->symbolicLink);
	free(dev->friendlyName);
	free(dev);
}

/**
 * Open an IMFMediaSource for a stored symbolic link.
 *
 * @return S_OK and *ppSource on success
 */
static HRESULT cam_mf_create_source(const WCHAR* symbolicLink, IMFMediaSource** ppSource)
{
	IMFAttributes* attr = NULL;
	HRESULT hr = MFCreateAttributes(&attr, 2);
	if (FAILED(hr))
		return hr;

	hr = IMFAttributes_SetGUID(attr, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE,
	                           &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID);
	if (SUCCEEDED(hr))
		hr = IMFAttributes_SetString(
		    attr, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK, symbolicLink);
	if (SUCCEEDED(hr))
		hr = MFCreateDeviceSource(attr, ppSource);

	IMFAttributes_Release(attr);
	return hr;
}

/* --------------------------------------------------------------------------
 * ICamHal::Enumerate
 * -------------------------------------------------------------------------- */

static UINT cam_mf_enumerate(ICamHal* ihal, ICamHalEnumCallback callback, CameraPlugin* ecam,
                             GENERIC_CHANNEL_CALLBACK* hchannel)
{
	CamMfHal* hal = (CamMfHal*)ihal;
	WINPR_ASSERT(hal);

	BOOL needUninit = FALSE;
	if (FAILED(cam_mf_co_init(&needUninit)))
		return 0;

	/* Fresh enumeration: clear the previous id -> symlink map. */
	HashTable_Clear(hal->devices);

	UINT count = 0;
	IMFAttributes* attr = NULL;
	IMFActivate** ppDevices = NULL;
	UINT32 devCount = 0;

	HRESULT hr = MFCreateAttributes(&attr, 1);
	if (SUCCEEDED(hr))
		hr = IMFAttributes_SetGUID(attr, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE,
		                           &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID);
	if (SUCCEEDED(hr))
		hr = MFEnumDeviceSources(attr, &ppDevices, &devCount);

	if (FAILED(hr))
	{
		WLog_ERR(TAG, "MFEnumDeviceSources failed: 0x%08" PRIX32, (UINT32)hr);
		goto cleanup;
	}

	for (UINT32 i = 0; i < devCount; i++)
	{
		WCHAR* wszSymlink = NULL;
		WCHAR* wszName = NULL;
		UINT32 cch = 0;

		if (FAILED(IMFActivate_GetAllocatedString(
		        ppDevices[i], &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK, &wszSymlink,
		        &cch)))
		{
			continue; /* a device with no symbolic link is unusable */
		}

		if (FAILED(IMFActivate_GetAllocatedString(
		        ppDevices[i], &MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME, &wszName, &cch)))
		{
			wszName = NULL; /* tolerate a missing friendly name */
		}

		CamMfDevice* dev = (CamMfDevice*)calloc(1, sizeof(CamMfDevice));
		if (!dev)
		{
			CoTaskMemFree(wszSymlink);
			CoTaskMemFree(wszName);
			continue;
		}

		size_t fnLen = 0;
		(void)_snprintf(dev->deviceId, sizeof(dev->deviceId), "mf-cam-%" PRIu32, i);
		dev->symbolicLink = cam_mf_wcsdup(wszSymlink);
		dev->friendlyName = wszName ? ConvertWCharToUtf8Alloc(wszName, &fnLen) : NULL;

		CoTaskMemFree(wszSymlink);
		CoTaskMemFree(wszName);

		if (!dev->symbolicLink)
		{
			cam_mf_device_free(dev);
			continue;
		}

		if (!HashTable_Insert(hal->devices, dev->deviceId, dev))
		{
			cam_mf_device_free(dev);
			continue;
		}

		count++;
		IFCALL(callback, ecam, hchannel, dev->deviceId,
		       dev->friendlyName ? dev->friendlyName : dev->deviceId);
	}

cleanup:
	if (ppDevices)
	{
		for (UINT32 i = 0; i < devCount; i++)
			IMFActivate_Release(ppDevices[i]);
		CoTaskMemFree(ppDevices);
	}
	if (attr)
		IMFAttributes_Release(attr);
	if (needUninit)
		CoUninitialize();

	WLog_INFO(TAG, "Enumerated %u camera(s)", count);
	return count;
}

/* MF stores frame size / frame rate as two UINT32 packed into a UINT64. The
 * MFGetAttributeSize / MFSetAttributeSize inline helpers aren't exposed when the
 * translation unit is compiled as C, so pack/unpack the UINT64 attribute directly. */
static HRESULT mf_get_2x32(IMFAttributes* attr, const GUID* key, UINT32* hi, UINT32* lo)
{
	UINT64 packed = 0;
	const HRESULT hr = IMFAttributes_GetUINT64(attr, key, &packed);
	if (SUCCEEDED(hr))
	{
		*hi = (UINT32)(packed >> 32);
		*lo = (UINT32)(packed & 0xFFFFFFFFu);
	}
	return hr;
}

static HRESULT mf_set_2x32(IMFAttributes* attr, const GUID* key, UINT32 hi, UINT32 lo)
{
	return IMFAttributes_SetUINT64(attr, key, ((UINT64)hi << 32) | (UINT64)lo);
}

/* --------------------------------------------------------------------------
 * ICamHal::GetMediaTypeDescriptions
 * -------------------------------------------------------------------------- */

static INT16 cam_mf_get_media_type_descriptions(ICamHal* ihal, const char* deviceId,
                                                WINPR_ATTR_UNUSED size_t streamIndex,
                                                const CAM_MEDIA_FORMAT_INFO* supportedFormats,
                                                size_t nSupportedFormats,
                                                CAM_MEDIA_TYPE_DESCRIPTION* mediaTypes,
                                                size_t* nMediaTypes)
{
	CamMfHal* hal = (CamMfHal*)ihal;
	WINPR_ASSERT(hal);

	const size_t maxMediaTypes = *nMediaTypes;
	size_t nTypes = 0;
	INT16 result = -1;
	BOOL needUninit = FALSE;

	CamMfDevice* dev = (CamMfDevice*)HashTable_GetItemValue(hal->devices, deviceId);
	if (!dev)
	{
		WLog_ERR(TAG, "Unknown deviceId %s", deviceId);
		*nMediaTypes = 0;
		return -1;
	}

	if (FAILED(cam_mf_co_init(&needUninit)))
	{
		*nMediaTypes = 0;
		return -1;
	}

	IMFMediaSource* source = NULL;
	IMFSourceReader* reader = NULL;

	if (FAILED(cam_mf_create_source(dev->symbolicLink, &source)) ||
	    FAILED(MFCreateSourceReaderFromMediaSource(source, NULL, &reader)))
	{
		WLog_ERR(TAG, "Unable to open MF source reader for %s", deviceId);
		goto cleanup;
	}

	/* Mirror v4l: pick the FIRST server-supported format the camera offers, and
	 * report every native (size, framerate) it has for that format. */
	for (size_t formatIndex = 0; formatIndex < nSupportedFormats; formatIndex++)
	{
		const CAM_MEDIA_FORMAT fmt = supportedFormats[formatIndex].inputFormat;
		/* Offer RAW formats only. A compressed format (MJPG/H264) lets the channel
		 * pass it through UNCAPPED, saturating the WSS tunnel on a real scene. A raw
		 * input forces a bandwidth-capped H.264 transcode — like the Linux/v4l path. */
		if (fmt == CAM_MEDIA_FORMAT_MJPG || fmt == CAM_MEDIA_FORMAT_H264)
			continue;

		GUID wantSubtype = WINPR_C_ARRAY_INIT;
		if (!ecamToMfSubtype(fmt, &wantSubtype))
			continue;

		BOOL formatFound = FALSE;

		for (DWORD typeIndex = 0;; typeIndex++)
		{
			IMFMediaType* nativeType = NULL;
			const HRESULT hr = IMFSourceReader_GetNativeMediaType(
			    reader, (DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, typeIndex, &nativeType);

			if (hr == MF_E_NO_MORE_TYPES)
				break;
			if (FAILED(hr) || !nativeType)
				break;

			GUID subtype = WINPR_C_ARRAY_INIT;
			UINT32 width = 0, height = 0, fpsNum = 0, fpsDen = 0;

			if (SUCCEEDED(IMFMediaType_GetGUID(nativeType, &MF_MT_SUBTYPE, &subtype)) &&
			    memcmp(&subtype, &wantSubtype, sizeof(GUID)) == 0 &&
			    SUCCEEDED(mf_get_2x32((IMFAttributes*)nativeType, &MF_MT_FRAME_SIZE, &width,
			                          &height)))
			{
				/* Bandwidth cap: skip resolutions above VGA — even H.264-encoded,
				 * a real 720p+ scene overruns the WSS tunnel. */
				if (width > CAM_MF_MAX_WIDTH || height > CAM_MF_MAX_HEIGHT)
				{
					IMFMediaType_Release(nativeType);
					continue;
				}
				if (FAILED(mf_get_2x32((IMFAttributes*)nativeType, &MF_MT_FRAME_RATE, &fpsNum,
				                       &fpsDen)) ||
				    fpsDen == 0)
				{
					fpsNum = CAM_MF_FRAMERATE_NUMERATOR_DEFAULT;
					fpsDen = CAM_MF_FRAMERATE_DENOMINATOR_DEFAULT;
				}

				formatFound = TRUE;
				if (result < 0)
					result = (INT16)formatIndex; /* the chosen supportedFormats index */
				mediaTypes->Format = supportedFormats[formatIndex].inputFormat;
				mediaTypes->Width = width;
				mediaTypes->Height = height;
				mediaTypes->FrameRateNumerator = fpsNum;
				mediaTypes->FrameRateDenominator = fpsDen;
				mediaTypes->PixelAspectRatioNumerator = 1;
				mediaTypes->PixelAspectRatioDenominator = 1;
				mediaTypes->Flags = AM_MEDIA_TYPE_DESCRIPTION_FLAG_Invalid;

				WLog_DBG(TAG, "Camera media type: fmt=%u %ux%u @ %u/%u",
				         supportedFormats[formatIndex].inputFormat, width, height, fpsNum, fpsDen);

				mediaTypes++;
				nTypes++;

				if (nTypes == maxMediaTypes)
				{
					IMFMediaType_Release(nativeType);
					WLog_WARN(TAG, "Reached media type buffer maximum %" PRIuz, maxMediaTypes);
					goto cleanup;
				}
			}

			IMFMediaType_Release(nativeType);
		}

		if (formatFound)
			goto cleanup; /* result already holds the matched index */
	}

cleanup:
	if (reader)
		IMFSourceReader_Release(reader);
	if (source)
	{
		IMFMediaSource_Shutdown(source);
		IMFMediaSource_Release(source);
	}
	if (needUninit)
		CoUninitialize();

	*nMediaTypes = nTypes;
	return result;
}

/* --------------------------------------------------------------------------
 * Activate / Deactivate (no-ops, like v4l)
 * -------------------------------------------------------------------------- */

static BOOL cam_mf_activate(WINPR_ATTR_UNUSED ICamHal* ihal, WINPR_ATTR_UNUSED const char* deviceId,
                            CAM_ERROR_CODE* errorCode)
{
	*errorCode = CAM_ERROR_CODE_None;
	return TRUE;
}

static BOOL cam_mf_deactivate(WINPR_ATTR_UNUSED ICamHal* ihal,
                              WINPR_ATTR_UNUSED const char* deviceId, CAM_ERROR_CODE* errorCode)
{
	*errorCode = CAM_ERROR_CODE_None;
	return TRUE;
}

/* --------------------------------------------------------------------------
 * Capture thread + StartStream / StopStream
 * -------------------------------------------------------------------------- */

/* Build the IMFMediaType the server negotiated, so SetCurrentMediaType selects
 * the camera's native format directly (no inserted MF transform). */
static HRESULT cam_mf_build_media_type(const CAM_MEDIA_TYPE_DESCRIPTION* desc, IMFMediaType** ppType)
{
	GUID subtype = WINPR_C_ARRAY_INIT;
	if (!ecamToMfSubtype(desc->Format, &subtype))
		return MF_E_INVALIDMEDIATYPE;

	IMFMediaType* mt = NULL;
	HRESULT hr = MFCreateMediaType(&mt);
	if (FAILED(hr))
		return hr;

	hr = IMFMediaType_SetGUID(mt, &MF_MT_MAJOR_TYPE, &MFMediaType_Video);
	if (SUCCEEDED(hr))
		hr = IMFMediaType_SetGUID(mt, &MF_MT_SUBTYPE, &subtype);
	if (SUCCEEDED(hr))
		hr = mf_set_2x32((IMFAttributes*)mt, &MF_MT_FRAME_SIZE, desc->Width, desc->Height);
	if (SUCCEEDED(hr) && desc->FrameRateDenominator != 0)
		hr = mf_set_2x32((IMFAttributes*)mt, &MF_MT_FRAME_RATE, desc->FrameRateNumerator,
		                 desc->FrameRateDenominator);

	if (FAILED(hr))
	{
		IMFMediaType_Release(mt);
		return hr;
	}
	*ppType = mt;
	return S_OK;
}

/* Release the open device (reader + source). The caller MUST have stopped the capture
 * thread first. Mirrors cam_v4l_stream_close_device. NULL-safe + idempotent. */
static void cam_mf_stream_close_device(CamMfStream* stream)
{
	if (stream->reader)
	{
		IMFSourceReader_Release(stream->reader);
		stream->reader = NULL;
	}
	if (stream->source)
	{
		IMFMediaSource_Shutdown(stream->source);
		IMFMediaSource_Release(stream->source);
		stream->source = NULL;
	}
}

/* Read-only capture loop. The device is already open (StartStream did it on the channel
 * thread); this thread just pumps samples to the callback — exactly like the v4l thread.
 * We join the process MTA so the cross-thread reader call is valid; the reader's lifetime
 * is owned by StartStream/StopStream, not here. */
static DWORD WINAPI cam_mf_capture_thread(LPVOID param)
{
	CamMfStream* stream = (CamMfStream*)param;
	WINPR_ASSERT(stream);

	BOOL needUninit = FALSE;
	if (FAILED(cam_mf_co_init(&needUninit)))
	{
		WLog_ERR(TAG, "capture thread: CoInitializeEx failed");
		return ERROR_INTERNAL_ERROR;
	}

	IMFSourceReader* reader = stream->reader;

	while (stream->streaming)
	{
		DWORD actualStreamIndex = 0;
		DWORD streamFlags = 0;
		LONGLONG timestamp = 0;
		IMFSample* sample = NULL;

		const HRESULT hr = IMFSourceReader_ReadSample(
		    reader, (DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, &actualStreamIndex, &streamFlags,
		    &timestamp, &sample);

		if (FAILED(hr))
		{
			WLog_ERR(TAG, "ReadSample failed: 0x%08" PRIX32, (UINT32)hr);
			break;
		}

		if (streamFlags & MF_SOURCE_READERF_ENDOFSTREAM)
		{
			if (sample)
				IMFSample_Release(sample);
			break;
		}

		if (!sample)
			continue; /* e.g. stream tick / format change with no data */

		IMFMediaBuffer* buffer = NULL;
		if (SUCCEEDED(IMFSample_ConvertToContiguousBuffer(sample, &buffer)))
		{
			BYTE* data = NULL;
			DWORD maxLen = 0, curLen = 0;
			if (SUCCEEDED(IMFMediaBuffer_Lock(buffer, &data, &maxLen, &curLen)))
			{
				EnterCriticalSection(&stream->lock);
				if (stream->streaming)
				{
					const UINT err =
					    stream->sampleCallback(stream->dev, stream->streamIndex, data, curLen);
					if (err != CHANNEL_RC_OK)
						WLog_ERR(TAG, "sampleCallback returned %" PRIu32, err);
				}
				LeaveCriticalSection(&stream->lock);
				IMFMediaBuffer_Unlock(buffer);
			}
			IMFMediaBuffer_Release(buffer);
		}

		IMFSample_Release(sample);
	}

	if (needUninit)
		CoUninitialize();

	return CHANNEL_RC_OK;
}

static CAM_ERROR_CODE cam_mf_stream_start(ICamHal* ihal, CameraDevice* dev, size_t streamIndex,
                                          const CAM_MEDIA_TYPE_DESCRIPTION* mediaType,
                                          ICamHalSampleCapturedCallback callback)
{
	CamMfHal* hal = (CamMfHal*)ihal;
	WINPR_ASSERT(hal);

	CamMfDevice* devRec = (CamMfDevice*)HashTable_GetItemValue(hal->devices, dev->deviceId);
	if (!devRec)
	{
		WLog_ERR(TAG, "Unknown deviceId %s", dev->deviceId);
		return CAM_ERROR_CODE_ItemNotFound;
	}

	/* Persistent per-device record (mirrors v4l): created once, reused across every
	 * start/stop. We never free/replace it on start — that record churn was the source
	 * of the use-after-free crashes. */
	CamMfStream* stream = (CamMfStream*)HashTable_GetItemValue(hal->streams, dev->deviceId);
	if (!stream)
	{
		stream = (CamMfStream*)calloc(1, sizeof(CamMfStream));
		if (!stream)
			return CAM_ERROR_CODE_OutOfMemory;
		if (!InitializeCriticalSectionEx(&stream->lock, 0, 0))
		{
			free(stream);
			return CAM_ERROR_CODE_OutOfMemory;
		}
		stream->symbolicLink = cam_mf_wcsdup(devRec->symbolicLink);
		if (!stream->symbolicLink || !HashTable_Insert(hal->streams, dev->deviceId, stream))
		{
			cam_mf_stream_free(stream); /* not yet in the table, so this just frees it */
			return CAM_ERROR_CODE_OutOfMemory;
		}
	}

	/* Like v4l: refuse a second concurrent start rather than tearing down the live one. */
	if (stream->streaming)
	{
		WLog_ERR(TAG, "Streaming already in progress, device %s", dev->deviceId);
		return CAM_ERROR_CODE_UnexpectedError;
	}

	stream->dev = dev;
	stream->streamIndex = streamIndex;
	stream->sampleCallback = callback;
	stream->mediaType = *mediaType;

	/* Put the channel thread into the process MTA once (kept alive for the session) so
	 * the reader we create here stays valid when the capture thread reads it. */
	if (!hal->comReady)
	{
		BOOL nu = FALSE;
		if (FAILED(cam_mf_co_init(&nu)))
		{
			WLog_ERR(TAG, "StartStream: CoInitializeEx failed");
			return CAM_ERROR_CODE_UnexpectedError;
		}
		hal->comReady = TRUE; /* deliberately not balanced — see CamMfHal.comReady */
	}

	/* Open the device SYNCHRONOUSLY here, on the channel thread (the crux of the v4l
	 * model). open/close are serialized with start/stop, so the capture thread never
	 * races the open and a failure is a real StartStream error (no zombie). */
	IMFMediaType* mfType = NULL;
	HRESULT hr = cam_mf_create_source(stream->symbolicLink, &stream->source);
	if (SUCCEEDED(hr))
		hr = MFCreateSourceReaderFromMediaSource(stream->source, NULL, &stream->reader);
	if (SUCCEEDED(hr))
		hr = cam_mf_build_media_type(&stream->mediaType, &mfType);
	if (SUCCEEDED(hr))
		hr = IMFSourceReader_SetCurrentMediaType(
		    stream->reader, (DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, NULL, mfType);
	if (mfType)
		IMFMediaType_Release(mfType);

	if (FAILED(hr))
	{
		WLog_ERR(TAG, "StartStream: failed to open device %s: 0x%08" PRIX32, dev->deviceId,
		         (UINT32)hr);
		cam_mf_stream_close_device(stream);
		return CAM_ERROR_CODE_UnexpectedError;
	}

	WLog_INFO(TAG, "Camera streaming: fmt=%u %ux%u @ %u/%u", stream->mediaType.Format,
	          stream->mediaType.Width, stream->mediaType.Height,
	          stream->mediaType.FrameRateNumerator, stream->mediaType.FrameRateDenominator);

	stream->streaming = TRUE;
	stream->captureThread = CreateThread(NULL, 0, cam_mf_capture_thread, stream, 0, NULL);
	if (!stream->captureThread)
	{
		stream->streaming = FALSE;
		cam_mf_stream_close_device(stream);
		return CAM_ERROR_CODE_OutOfMemory;
	}

	return CAM_ERROR_CODE_None;
}

static CAM_ERROR_CODE cam_mf_stream_stop(CamMfStream* stream)
{
	if (!stream || !stream->streaming)
		return CAM_ERROR_CODE_None;

	stream->streaming = FALSE; /* signals the capture thread to exit */

	if (stream->captureThread)
	{
		(void)WaitForSingleObject(stream->captureThread, INFINITE);
		(void)CloseHandle(stream->captureThread);
		stream->captureThread = NULL;
	}

	/* The capture thread is gone, so the reader is now idle — safe to release here on
	 * the channel thread (the same apartment that created it). Under the lock to pair
	 * with the callback's lock usage. */
	EnterCriticalSection(&stream->lock);
	cam_mf_stream_close_device(stream);
	LeaveCriticalSection(&stream->lock);

	return CAM_ERROR_CODE_None;
}

static CAM_ERROR_CODE cam_mf_stream_stop_by_device_id(ICamHal* ihal, const char* deviceId,
                                                      WINPR_ATTR_UNUSED size_t streamIndex)
{
	CamMfHal* hal = (CamMfHal*)ihal;
	WINPR_ASSERT(hal);

	CamMfStream* stream = (CamMfStream*)HashTable_GetItemValue(hal->streams, deviceId);
	if (!stream)
		return CAM_ERROR_CODE_NotInitialized;

	return cam_mf_stream_stop(stream);
}

/* OBJECT_FREE_FN for the streams hash table value. */
static void cam_mf_stream_free(void* obj)
{
	CamMfStream* stream = (CamMfStream*)obj;
	if (!stream)
		return;

	cam_mf_stream_stop(stream);         /* joins the thread + releases the device if live */
	cam_mf_stream_close_device(stream); /* belt-and-braces if it was opened but not streaming */
	DeleteCriticalSection(&stream->lock);
	free(stream->symbolicLink);
	free(stream);
}

/* --------------------------------------------------------------------------
 * Free + subsystem entry point
 * -------------------------------------------------------------------------- */

static CAM_ERROR_CODE cam_mf_free(ICamHal* ihal)
{
	CamMfHal* hal = (CamMfHal*)ihal;
	if (!hal)
		return CAM_ERROR_CODE_NotInitialized;

	HashTable_Free(hal->streams); /* stops + frees any active streams */
	HashTable_Free(hal->devices);

	free(hal);

	(void)MFShutdown();
	return CAM_ERROR_CODE_None;
}

FREERDP_ENTRY_POINT(UINT VCAPITYPE mf_freerdp_rdpecam_client_subsystem_entry(
    PFREERDP_CAMERA_HAL_ENTRY_POINTS pEntryPoints))
{
	UINT ret = ERROR_INTERNAL_ERROR;
	WINPR_ASSERT(pEntryPoints);

	if (FAILED(MFStartup(MF_VERSION, MFSTARTUP_LITE)))
	{
		WLog_ERR(TAG, "MFStartup failed");
		return ERROR_INTERNAL_ERROR;
	}

	CamMfHal* hal = (CamMfHal*)calloc(1, sizeof(CamMfHal));
	if (!hal)
	{
		(void)MFShutdown();
		return CHANNEL_RC_NO_MEMORY;
	}

	hal->iHal.Enumerate = cam_mf_enumerate;
	hal->iHal.GetMediaTypeDescriptions = cam_mf_get_media_type_descriptions;
	hal->iHal.Activate = cam_mf_activate;
	hal->iHal.Deactivate = cam_mf_deactivate;
	hal->iHal.StartStream = cam_mf_stream_start;
	hal->iHal.StopStream = cam_mf_stream_stop_by_device_id;
	hal->iHal.Free = cam_mf_free;

	hal->devices = HashTable_New(FALSE);
	hal->streams = HashTable_New(FALSE);
	if (!hal->devices || !hal->streams)
		goto error;

	if (!HashTable_SetupForStringData(hal->devices, FALSE) ||
	    !HashTable_SetupForStringData(hal->streams, FALSE))
		goto error;

	{
		wObject* devObj = HashTable_ValueObject(hal->devices);
		wObject* strObj = HashTable_ValueObject(hal->streams);
		WINPR_ASSERT(devObj);
		WINPR_ASSERT(strObj);
		devObj->fnObjectFree = cam_mf_device_free;
		strObj->fnObjectFree = cam_mf_stream_free;
	}

	ret = pEntryPoints->pRegisterCameraHal(pEntryPoints->plugin, &hal->iHal);
	if (ret != CHANNEL_RC_OK)
	{
		WLog_ERR(TAG, "RegisterCameraHal failed with error %" PRIu32, ret);
		goto error;
	}

	return ret;

error:
	cam_mf_free(&hal->iHal);
	return ret;
}
