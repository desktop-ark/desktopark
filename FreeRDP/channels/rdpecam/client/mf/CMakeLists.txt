# FreeRDP: A Remote Desktop Protocol Implementation
# FreeRDP cmake build script
#
# Copyright 2026 RDD Software Inc.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# Windows-only camera capture backend (Media Foundation). Sibling of the v4l
# subsystem; guarded by WITH_MF so non-Windows builds never reference it.
if(WITH_MF)

  define_channel_client_subsystem("rdpecam" "mf" "")

  set(${MODULE_PREFIX}_SRCS camera_mf.c)

  # Media Foundation capture + COM GUIDs (system libs, no third-party deps).
  set(${MODULE_PREFIX}_LIBS winpr freerdp mfplat mf mfreadwrite mfuuid ole32)

  include_directories(..)

  add_channel_client_subsystem_library(${MODULE_PREFIX} ${MODULE_NAME} ${CHANNEL_NAME} "" TRUE "")

endif()
