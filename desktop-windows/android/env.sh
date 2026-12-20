# Android toolchain inside WSL Ubuntu (all user-space under ~/android, ~/.cargo).
# NDK is pinned by freeRDPCore/build.gradle (ndkVersion). Sourced by build.sh.
export JAVA_HOME=$HOME/android/jdk
export ANDROID_HOME=$HOME/android/sdk ANDROID_SDK_ROOT=$HOME/android/sdk
export NDK_HOME=$ANDROID_HOME/ndk/29.0.13113456
export PATH=$HOME/.cargo/bin:$HOME/android/node/bin:$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$PATH

for need in "$JAVA_HOME/bin/java" "$NDK_HOME" "$HOME/.cargo/bin/cargo" "$HOME/android/node/bin/node"; do
  if [ ! -e "$need" ]; then
    echo "missing toolchain piece: $need — install it first (see the Android build notes)" >&2
    exit 1
  fi
done
