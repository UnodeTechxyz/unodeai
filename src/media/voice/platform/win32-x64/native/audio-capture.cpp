#include <windows.h>
#include <tlhelp32.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <mmreg.h>
#include <node_api.h>
#include <stdint.h>
#include <math.h>

#define API_LIST(X) \
  X(napi_throw_error) X(napi_create_function) X(napi_set_named_property) \
  X(napi_get_cb_info) X(napi_get_named_property) X(napi_get_value_double) \
  X(napi_typeof) X(napi_create_string_utf8) X(napi_create_buffer_copy) \
  X(napi_get_undefined) X(napi_call_function) X(napi_create_threadsafe_function) \
  X(napi_call_threadsafe_function) X(napi_release_threadsafe_function) X(napi_add_env_cleanup_hook)
#define DECLARE(name) static decltype(&name) p_##name;
API_LIST(DECLARE)
#undef DECLARE

static DWORD min(DWORD a, DWORD b) { return a < b ? a : b; }

enum Reason : LONG { Running, Stop, Cap, Cancel, Denied, Unavailable, Lost, Failed };
struct Frame { const char* event; DWORD length; BYTE bytes[1]; };
struct Capture {
  volatile LONG reason = Running, started = 0;
  volatile LONG64 lease = 0, readyAt = 0;
  DWORD maxSamples = 0, maxMs = 0, samples = 0;
  HANDLE parent = nullptr, wake = nullptr, worker = nullptr, watchdog = nullptr;
  napi_threadsafe_function tsfn = nullptr;
#ifdef VOICE_TEST_BACKEND
  bool syntheticParent = false, syntheticLaterDiscontinuity = false;
#endif
};
static Capture capture;
static LONG readReason() { return InterlockedCompareExchange(&capture.reason, 0, 0); }
static void request(Reason reason) {
  if (reason == Cancel || reason >= Denied) {
    LONG old;
    do {
      old = readReason();
      if (old == Cancel || old >= Denied) break;
    } while (InterlockedCompareExchange(&capture.reason, reason, old) != old);
  } else if (reason == Cap) {
    LONG old = readReason();
    while ((old == Running || old == Stop) && InterlockedCompareExchange(&capture.reason, Cap, old) != old) old = readReason();
  } else InterlockedCompareExchange(&capture.reason, reason, Running);
  SetEvent(capture.wake);
}
static void wipe(Frame* frame) {
  SecureZeroMemory(frame->bytes, frame->length);
  HeapFree(GetProcessHeap(), 0, frame);
}
static void deliver(napi_env env, napi_value callback, void*, void* data) {
  Frame* frame = static_cast<Frame*>(data);
  if (env && callback) {
    napi_value args[2], receiver;
    if (p_napi_create_string_utf8(env, frame->event, NAPI_AUTO_LENGTH, &args[0]) == napi_ok &&
        (frame->length ? p_napi_create_buffer_copy(env, frame->length, frame->bytes, nullptr, &args[1])
                       : p_napi_get_undefined(env, &args[1])) == napi_ok &&
        p_napi_get_undefined(env, &receiver) == napi_ok)
      p_napi_call_function(env, receiver, callback, 2, args, nullptr);
    else request(Failed);
  }
  wipe(frame);
}
static bool emit(const char* event, const BYTE* bytes = nullptr, DWORD length = 0) {
  Frame* frame = static_cast<Frame*>(HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof(Frame) + length));
  if (!frame) { request(Failed); return false; }
  frame->event = event; frame->length = length;
  if (bytes) memcpy(frame->bytes, bytes, length);
  if (p_napi_call_threadsafe_function(capture.tsfn, frame, napi_tsfn_nonblocking) != napi_ok) {
    wipe(frame); request(Failed); return false;
  }
  return true;
}
static bool ready() {
  if (readReason() != Running) return false;
  InterlockedExchange64(&capture.readyAt, GetTickCount64());
  return emit("ready");
}
static bool packet(const BYTE* bytes, DWORD samples) {
  while (samples && readReason() == Running) {
    const ULONGLONG at = InterlockedCompareExchange64(&capture.readyAt, 0, 0);
    if (at && GetTickCount64() - at >= capture.maxMs) { request(Cap); return false; }
    DWORD n = min(min(samples, 16000ul), capture.maxSamples - capture.samples);
    if (n && !emit("pcm", bytes, n * 2)) return false;
    capture.samples += n;
    if (capture.samples == capture.maxSamples) { request(Cap); return false; }
    samples -= n;
    if (bytes) bytes += n * 2;
  }
  return readReason() == Running;
}
// WASAPI's discontinuity flag is not meaningful for the first packet after Start.
static bool capturePacket(const BYTE* bytes, DWORD count, DWORD flags, bool& firstPacket) {
  const bool discontinuity = !firstPacket && (flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY);
  firstPacket = false;
  if (discontinuity || (count && !(flags & AUDCLNT_BUFFERFLAGS_SILENT) && !bytes)) {
    request(Lost); return false;
  }
  return packet(flags & AUDCLNT_BUFFERFLAGS_SILENT ? nullptr : bytes, count);
}
static HANDLE actualParent(DWORD pid) {
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot == INVALID_HANDLE_VALUE) return nullptr;
  PROCESSENTRY32W entry = {}; entry.dwSize = sizeof(entry);
  bool match = false;
  if (Process32FirstW(snapshot, &entry)) do {
    if (entry.th32ProcessID == GetCurrentProcessId()) { match = entry.th32ParentProcessID == pid; break; }
  } while (Process32NextW(snapshot, &entry));
  CloseHandle(snapshot);
  if (!match) return nullptr;
  HANDLE parent = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!parent) return nullptr;
  FILETIME parentCreated, childCreated, exit, kernel, user;
  if (!GetProcessTimes(parent, &parentCreated, &exit, &kernel, &user) ||
      !GetProcessTimes(GetCurrentProcess(), &childCreated, &exit, &kernel, &user) ||
      CompareFileTime(&parentCreated, &childCreated) >= 0 ||
      WaitForSingleObject(parent, 0) != WAIT_TIMEOUT) { CloseHandle(parent); return nullptr; }
  return parent;
}
static const GUID pcmSubtype = {1, 0, 0x10, {0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71}};
static bool exactPcm(const WAVEFORMATEX* format) {
  if (!format || format->nChannels != 1 || format->nSamplesPerSec != 16000 ||
      format->nAvgBytesPerSec != 32000 || format->nBlockAlign != 2 || format->wBitsPerSample != 16) return false;
  if (format->wFormatTag == WAVE_FORMAT_PCM) return true;
  if (format->wFormatTag != WAVE_FORMAT_EXTENSIBLE || format->cbSize < 22) return false;
  const auto* extended = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(format);
  return extended->Samples.wValidBitsPerSample == 16 && IsEqualGUID(extended->SubFormat, pcmSubtype);
}
#ifdef VOICE_TEST_BACKEND
// This build contains no device-opening code.
static DWORD WINAPI record(void*) {
  if (ready()) {
    const BYTE pcm[] = {1, 0, 2, 0, 3, 0, 4, 0};
    bool silence = false, firstPacket = true;
    while (readReason() == Running) {
      DWORD flags = silence ? AUDCLNT_BUFFERFLAGS_SILENT : 0;
      if (firstPacket || capture.syntheticLaterDiscontinuity) flags |= AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY;
      if (!capturePacket(silence ? nullptr : pcm, 4, flags, firstPacket)) break;
      silence = !silence;
      WaitForSingleObject(capture.wake, 100);
    }
  }
  return 0;
}
#else
static Reason audioError(HRESULT hr, bool opened) {
  if (hr == E_ACCESSDENIED) return Denied;
  return opened ? Lost : Unavailable;
}
static DWORD WINAPI record(void*) {
  HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(hr)) { request(Unavailable); return 0; }
  IMMDeviceEnumerator* enumerator = nullptr;
  IMMDevice* endpoint = nullptr;
  IAudioClient* client = nullptr;
  IAudioCaptureClient* reader = nullptr;
  HANDLE audio = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  bool opened = false;
  WAVEFORMATEX format = { WAVE_FORMAT_PCM, 1, 16000, 32000, 2, 16, 0 };
  do {
    if (!audio || readReason() != Running) break;
    hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_INPROC_SERVER,
                          __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&enumerator));
    if (FAILED(hr) || readReason() != Running) break;
    hr = enumerator->GetDefaultAudioEndpoint(eCapture, eConsole, &endpoint);
    if (FAILED(hr) || readReason() != Running) break;
    hr = endpoint->Activate(__uuidof(IAudioClient), CLSCTX_INPROC_SERVER, nullptr, reinterpret_cast<void**>(&client));
    if (FAILED(hr)) break;
    // Only the exact Windows PCM conversion is qualified; never reinterpret mix bytes.
    hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
        2000000, 0, &format, nullptr);
    if (FAILED(hr) && hr != E_ACCESSDENIED && readReason() == Running) {
      // Retry an already-exact shared mix without conversion flags. No other mix
      // format has a qualified fallback converter: fail closed rather than label
      // floating-point, stereo or another sample rate as voice PCM.
      WAVEFORMATEX* mix = nullptr;
      const HRESULT mixHr = client->GetMixFormat(&mix);
      if (mixHr == E_ACCESSDENIED) hr = mixHr;
      if (SUCCEEDED(mixHr) && exactPcm(mix) && readReason() == Running) {
        client->Release(); client = nullptr;
        hr = endpoint->Activate(__uuidof(IAudioClient), CLSCTX_INPROC_SERVER, nullptr, reinterpret_cast<void**>(&client));
        if (SUCCEEDED(hr) && readReason() == Running) {
          hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK, 2000000, 0, mix, nullptr);
        }
      }
      if (mix) CoTaskMemFree(mix);
    }
    if (FAILED(hr) || readReason() != Running) break;
    hr = client->SetEventHandle(audio);
    if (FAILED(hr)) break;
    hr = client->GetService(__uuidof(IAudioCaptureClient), reinterpret_cast<void**>(&reader));
    if (FAILED(hr) || readReason() != Running) break;
    hr = client->Start();
    if (FAILED(hr)) break;
    opened = true;
    if (!ready()) break;
    HANDLE waits[] = {capture.wake, audio};
    bool firstPacket = true;
    while (readReason() == Running) {
      DWORD wait = WaitForMultipleObjects(2, waits, FALSE, 100);
      if (wait == WAIT_FAILED) { hr = E_FAIL; break; }
      if (wait != WAIT_OBJECT_0 + 1 && wait != WAIT_TIMEOUT) continue;
      UINT32 available = 0;
      while (readReason() == Running) {
        hr = reader->GetNextPacketSize(&available);
        if (FAILED(hr) || !available) break;
        BYTE* bytes = nullptr; UINT32 count = 0; DWORD flags = 0;
        hr = reader->GetBuffer(&bytes, &count, &flags, nullptr, nullptr);
        if (FAILED(hr)) break;
        capturePacket(bytes, count, flags, firstPacket);
        hr = reader->ReleaseBuffer(count);
        if (FAILED(hr)) break;
      }
      if (FAILED(hr)) break;
    }
  } while (false);
  if (FAILED(hr)) request(audioError(hr, opened));
  else if (readReason() == Running) request(Unavailable);
  if (opened) {
    if (FAILED(client->Stop())) request(Lost);
    if (FAILED(client->Reset())) request(Lost);
  }
  if (reader) reader->Release();
  if (client) client->Release();
  if (endpoint) endpoint->Release();
  if (enumerator) enumerator->Release();
  if (audio) CloseHandle(audio);
  CoUninitialize();
  return 0;
}
#endif
static bool parentAlive() { return WaitForSingleObject(capture.parent, 0) == WAIT_TIMEOUT; }
static DWORD WINAPI supervise(void*) {
  const ULONGLONG began = GetTickCount64();
  DWORD wait = WAIT_TIMEOUT;
  while ((wait = WaitForSingleObject(capture.worker, 20)) == WAIT_TIMEOUT) {
    const ULONGLONG now = GetTickCount64();
    const ULONGLONG at = InterlockedCompareExchange64(&capture.readyAt, 0, 0);
    if (!parentAlive()) request(Cancel);
    const ULONGLONG lease = InterlockedCompareExchange64(&capture.lease, 0, 0);
    if (now >= lease && now - lease >= 3000) request(Cancel);
    if (at && now >= at && now - at >= capture.maxMs) request(Cap);
    if (!at && now - began >= 10000) request(Unavailable);
    if (readReason() != Running) {
      wait = WaitForSingleObject(capture.worker, 3500);
      break;
    }
  }
  if (wait != WAIT_OBJECT_0) TerminateProcess(GetCurrentProcess(), 13);
  if (!parentAlive()) TerminateProcess(GetCurrentProcess(), 14);
  const char* event = "failed";
  switch (readReason()) {
    case Stop: event = "stop"; break;
    case Cap: event = "cap"; break;
    case Cancel: event = "cancelled"; break;
    case Denied: event = "permission-denied"; break;
    case Unavailable: event = "device-unavailable"; break;
    case Lost: event = "device-lost"; break;
    default: break;
  }
  // Terminal delivery only after the capture thread has released COM and returned.
  if (!emit(event)) TerminateProcess(GetCurrentProcess(), 13);
  p_napi_release_threadsafe_function(capture.tsfn, napi_tsfn_release);
  return 0;
}
static void cleanup(void*) {
  if (!capture.watchdog) return;
  request(Cancel);
  if (WaitForSingleObject(capture.watchdog, 4500) != WAIT_OBJECT_0) TerminateProcess(GetCurrentProcess(), 13);
  CloseHandle(capture.watchdog); CloseHandle(capture.worker);
  CloseHandle(capture.wake); CloseHandle(capture.parent);
}
static napi_value fail(napi_env env, const char* message) {
  p_napi_throw_error(env, nullptr, message); return nullptr;
}
static bool integer(napi_env env, napi_value options, const char* key, DWORD& output) {
  napi_value value; napi_valuetype type; double n;
  if (p_napi_get_named_property(env, options, key, &value) != napi_ok ||
      p_napi_typeof(env, value, &type) != napi_ok || type != napi_number ||
      p_napi_get_value_double(env, value, &n) != napi_ok ||
      !isfinite(n) || n < 1 || n > UINT32_MAX || floor(n) != n) return false;
  output = static_cast<DWORD>(n); return true;
}
static napi_value undefined(napi_env env) {
  napi_value value = nullptr; p_napi_get_undefined(env, &value); return value;
}
static napi_value start(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value args[2], name; napi_valuetype type;
  DWORD samples, bytes, ms, pid;
  if (p_napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 2 ||
      p_napi_typeof(env, args[0], &type) != napi_ok || type != napi_object ||
      p_napi_typeof(env, args[1], &type) != napi_ok || type != napi_function ||
      !integer(env, args[0], "maxSamples", samples) || !integer(env, args[0], "maxBytes", bytes) ||
      !integer(env, args[0], "maxMs", ms) || !integer(env, args[0], "parentPid", pid) || bytes < 2)
    return fail(env, "Invalid capture arguments");
  if (InterlockedCompareExchange(&capture.started, 1, 0) != 0) return fail(env, "Capture already started");
  capture.maxSamples = min(min(samples, bytes / 2), 960000ul);
  capture.maxMs = min(ms, 60000ul);
  capture.parent = actualParent(pid);
#ifdef VOICE_TEST_BACKEND
  DWORD signalParent = 0, laterDiscontinuity = 0;
  capture.syntheticLaterDiscontinuity = integer(env, args[0], "testLaterDiscontinuity", laterDiscontinuity) && laterDiscontinuity == 1;
  // Test-only replacement of an already-validated parent handle with an event.
  // This allows deterministic proof of the same watchdog wait under job
  // objects which may themselves terminate descendants when a parent exits.
  if (capture.parent && integer(env, args[0], "testParentSignal", signalParent) && signalParent == 1) {
    CloseHandle(capture.parent);
    capture.parent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    capture.syntheticParent = true;
  }
#endif
  capture.wake = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (!capture.parent || !capture.wake ||
      p_napi_create_string_utf8(env, "voice capture", NAPI_AUTO_LENGTH, &name) != napi_ok ||
      p_napi_create_threadsafe_function(env, args[1], nullptr, name, 64, 1, nullptr, nullptr,
                                       nullptr, deliver, &capture.tsfn) != napi_ok) {
    if (capture.parent) CloseHandle(capture.parent);
    if (capture.wake) CloseHandle(capture.wake);
    return fail(env, "Capture initialization failed");
  }
  InterlockedExchange64(&capture.lease, GetTickCount64());
  // No worker may open a device before supervision exists.
  capture.worker = CreateThread(nullptr, 0, record, nullptr, CREATE_SUSPENDED, nullptr);
  if (!capture.worker) {
    p_napi_release_threadsafe_function(capture.tsfn, napi_tsfn_abort);
    CloseHandle(capture.parent); CloseHandle(capture.wake);
    return fail(env, "Capture thread failed");
  }
  capture.watchdog = CreateThread(nullptr, 0, supervise, nullptr, 0, nullptr);
  if (!capture.watchdog || ResumeThread(capture.worker) == DWORD(-1)) TerminateProcess(GetCurrentProcess(), 13);
  return undefined(env);
}
static napi_value stop(napi_env env, napi_callback_info) {
  if (capture.watchdog) request(Stop); return undefined(env);
}
static napi_value cancel(napi_env env, napi_callback_info) {
  if (capture.watchdog) request(Cancel); return undefined(env);
}
static napi_value renewLease(napi_env env, napi_callback_info) {
  InterlockedExchange64(&capture.lease, GetTickCount64()); return undefined(env);
}
#ifdef VOICE_TEST_BACKEND
static napi_value signalParentExit(napi_env env, napi_callback_info) {
  if (!capture.syntheticParent || !capture.parent) return fail(env, "No synthetic parent handle");
  SetEvent(capture.parent);
  return undefined(env);
}
static napi_value testBackend(napi_env env, napi_callback_info) {
  WAVEFORMATEXTENSIBLE mix = {};
  mix.Format = { WAVE_FORMAT_PCM, 1, 16000, 32000, 2, 16, 0 };
  if (!exactPcm(&mix.Format)) return fail(env, "Exact PCM fixture rejected");
  mix.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE; mix.Format.cbSize = 22;
  mix.Samples.wValidBitsPerSample = 16; mix.SubFormat = pcmSubtype;
  if (!exactPcm(&mix.Format)) return fail(env, "Extensible PCM fixture rejected");
  mix.SubFormat.Data1 = 3;
  if (exactPcm(&mix.Format)) return fail(env, "Float fixture admitted");
  mix.SubFormat = pcmSubtype; mix.Format.nSamplesPerSec = 48000;
  if (exactPcm(&mix.Format)) return fail(env, "Wrong rate fixture admitted");
  mix.Format.nSamplesPerSec = 16000; mix.Format.nChannels = 2;
  if (exactPcm(&mix.Format)) return fail(env, "Stereo fixture admitted");
  return undefined(env);
}
#endif
NAPI_MODULE_INIT() {
  HMODULE host = GetModuleHandleW(nullptr);
#define RESOLVE(name) p_##name = reinterpret_cast<decltype(p_##name)>(GetProcAddress(host, #name));
  API_LIST(RESOLVE)
#undef RESOLVE
#define CHECK(name) if (!p_##name) { if (p_napi_throw_error) p_napi_throw_error(env, nullptr, "Missing host exports"); return nullptr; }
  API_LIST(CHECK)
#undef CHECK
  if (p_napi_add_env_cleanup_hook(env, cleanup, nullptr) != napi_ok) return fail(env, "Cannot register cleanup");
#define EXPORT(name) { napi_value fn; if (p_napi_create_function(env, #name, NAPI_AUTO_LENGTH, name, nullptr, &fn) != napi_ok || p_napi_set_named_property(env, exports, #name, fn) != napi_ok) return fail(env, "Cannot export capture"); }
  EXPORT(start)
  EXPORT(stop)
  EXPORT(cancel)
  EXPORT(renewLease)
#ifdef VOICE_TEST_BACKEND
  EXPORT(testBackend)
  EXPORT(signalParentExit)
#endif
#undef EXPORT
  return exports;
}
