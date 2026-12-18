#import <AVFoundation/AVFoundation.h>
#import <CFNetwork/CFNetwork.h>
#ifndef VOICE_TEST_BACKEND
#import <CoreAudio/CoreAudio.h>
#import <dispatch/dispatch.h>
#endif

#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <functional>
#include <limits>
#include <memory>
#include <poll.h>
#include <signal.h>
#include <sys/uio.h>
#include <thread>
#include <unistd.h>
#include <vector>

namespace {
using Clock = std::chrono::steady_clock;
using namespace std::chrono_literals;
constexpr unsigned kRate = 16000;
constexpr unsigned kSessionBytes = 36;
constexpr unsigned kHeaderBytes = 5;
constexpr unsigned kSlotFrames = 4096;
constexpr unsigned kSlots = 8;
constexpr unsigned kOutputFrames = 1024;
static_assert(__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__);

enum Frame : uint8_t { Ready = 1, Pcm, Released, Stop, Cancel, Lease, Cap };
enum class End { Running, Stop, Cap, Denied = 10, Unavailable, Lost, Failed, Cancelled, Missing };
enum ProxyExit { Direct = 0, ProxyUnsupported = 20, ProxyReadFailed = 21 };
static_assert(std::atomic<size_t>::is_always_lock_free && std::atomic<bool>::is_always_lock_free &&
              std::atomic<End>::is_always_lock_free);

void wipe(void* address, size_t size) {
  auto* bytes = static_cast<volatile uint8_t*>(address);
  while (size--) *bytes++ = 0;
}

bool sessionId(const char* id) {
  if (std::strlen(id) != kSessionBytes) return false;
  for (unsigned i = 0; i < kSessionBytes; ++i) {
    const char c = id[i];
    if (i == 8 || i == 13 || i == 18 || i == 23) {
      if (c != '-') return false;
    } else if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
  }
  return true;
}

bool number(const char* text, unsigned maximum, unsigned& result) {
  if (*text < '1' || *text > '9') return false;
  result = 0;
  for (; *text; ++text) {
    if (*text < '0' || *text > '9') return false;
    const unsigned digit = *text - '0';
    if (result > (maximum - digit) / 10) return false;
    result = result * 10 + digit;
  }
  return true;
}

std::array<uint8_t, kHeaderBytes> header(Frame type, unsigned length = 0) {
  return {type, uint8_t(length), uint8_t(length >> 8), uint8_t(length >> 16), uint8_t(length >> 24)};
}

// Both Unix pipes and the socketpairs used by Node can return partial writes.
// A short write or a full pipe invalidates the stream. Never wait or retry the suffix.
bool send(Frame type, const void* payload = nullptr, unsigned length = 0) {
  auto bytes = header(type, length);
  auto release = header(Released);
  iovec vectors[] = {{bytes.data(), bytes.size()}, {const_cast<void*>(payload), length}};
  if (type == Cap) vectors[1] = {release.data(), release.size()};
  ssize_t written;
  do {
    written = writev(STDOUT_FILENO, vectors, vectors[1].iov_len ? 2 : 1);
  } while (written < 0 && errno == EINTR);
  return written == static_cast<ssize_t>(bytes.size() + vectors[1].iov_len);
}

bool nonblocking(int fd) {
  const int flags = fcntl(fd, F_GETFL);
  return flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

struct Capture {
  const char* id;
  unsigned maxSamples;
  std::chrono::milliseconds duration;
  pid_t parent;
  const Clock::time_point began = Clock::now();
  std::atomic<Clock::time_point> readyAt{Clock::time_point{}};
  std::atomic<End> end{End::Running};
  std::atomic<bool> finished{false};
  unsigned samples = 0;

  void request(End next) {
    End old = end.load();
    while (old == End::Running || (old == End::Stop && next != End::Stop) ||
           (old == End::Cap && next >= End::Denied)) {
      if (end.compare_exchange_weak(old, next)) break;
    }
  }

  bool ready() {
    if (end != End::Running) return false;
    if (!send(Ready, id, kSessionBytes)) {
      request(End::Failed);
      return false;
    }
    readyAt.store(Clock::now());
    return true;
  }

  void checkDuration(Clock::time_point now) {
    const auto at = readyAt.load();
    if (end == End::Running && at != Clock::time_point{} && now - at >= duration) {
      End running = End::Running;
      end.compare_exchange_strong(running, End::Cap);
    }
  }

  bool maySendAudio() const {
    const auto reason = end.load();
    return reason == End::Running || reason == End::Stop;
  }

  void emit(AVAudioPCMBuffer* pcm) {
    checkDuration(Clock::now());
    if (!maySendAudio()) return;
    const unsigned count = std::min(pcm.frameLength, maxSamples - samples);
    if (!count) return;
    const auto* channels = pcm.int16ChannelData;
    if (!channels || !channels[0] || !send(Pcm, channels[0], count * sizeof(int16_t))) {
      request(End::Failed);
      return;
    }
    samples += count;
    if (samples == maxSamples) request(End::Cap);
  }
};

void supervise(Capture& capture) {
  std::array<uint8_t, kHeaderBytes + kSessionBytes> control{};
  size_t used = 0;
  bool readControls = true;
  auto lease = capture.began;
  Clock::time_point ending{};
  while (!capture.finished) {
    const auto now = Clock::now();
    if (getppid() != capture.parent || now - lease >= 3s) capture.request(End::Cancelled);
    capture.checkDuration(now);
    if (capture.readyAt.load() == Clock::time_point{} && now - capture.began >= 10s &&
        capture.end == End::Running) capture.request(End::Unavailable);
    if (capture.end != End::Running) {
      if (ending == Clock::time_point{}) ending = now;
      if (now - ending >= 3500ms) _exit(static_cast<int>(End::Failed));
    }

    pollfd input{STDIN_FILENO, POLLIN, 0};
    const int signalled = poll(readControls ? &input : nullptr, readControls ? 1 : 0, 20);
    if (signalled == 0 || (signalled < 0 && errno == EINTR)) continue;
    if (signalled < 0 || input.revents & (POLLERR | POLLNVAL)) {
      capture.request(End::Failed);
      readControls = false;
      continue;
    }
    const ssize_t count = read(STDIN_FILENO, control.data() + used, control.size() - used);
    if (count < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) continue;
    if (count <= 0) {
      capture.request(count == 0 && !used ? End::Cancelled : End::Failed);
      readControls = false;
      continue;
    }
    used += size_t(count);
    const auto type = control[0];
    if ((used >= kHeaderBytes &&
         ((type != Stop && type != Cancel && type != Lease) ||
          control[1] != kSessionBytes || control[2] || control[3] || control[4])) ||
        (used == control.size() && std::memcmp(control.data() + kHeaderBytes, capture.id, kSessionBytes))) {
      capture.request(End::Failed);
      readControls = false;
      continue;
    }
    if (used < control.size()) continue;
    if (type == Cancel) capture.request(End::Cancelled);
    else if (type == Stop) capture.request(End::Stop);
    else lease = Clock::now();
    used = 0;
  }
}

// Fixed single-writer, single-reader storage. The tap only copies PCM and
// never waits for the converter or the parent pipe.
class InputQueue {
 public:
  explicit InputQueue(AVAudioFormat* format)
      : format_(*format.streamDescription), buffers_(format.isInterleaved ? 1 : format.channelCount),
        planeBytes_(kSlotFrames * format_.mBytesPerFrame), slotBytes_(planeBytes_ * buffers_),
        bytes_(kSlots * slotBytes_) {}

  void push(AVAudioPCMBuffer* buffer) {
    if (!accepting_ || error_ != End::Running) return;
    if (writing_.exchange(true)) {
      error_.store(End::Failed);
      return;
    }
    if (accepting_) copyFromTap(buffer);
    writing_.store(false);
  }

  void close() {
    accepting_.store(false);
    while (writing_) std::this_thread::sleep_for(1ms);
  }

  End error() const { return error_.load(); }
  bool pending() const { return read_.load() != written_.load(); }

  unsigned copyTo(AVAudioPCMBuffer* target, unsigned limit) {
    const auto read = read_.load(std::memory_order_relaxed);
    if (read == written_.load(std::memory_order_acquire)) return 0;
    const unsigned count = std::min(limit, frames_[read % kSlots] - offset_);
    const size_t length = count * format_.mBytesPerFrame;
    target.frameLength = count;
    auto* out = target.mutableAudioBufferList;
    for (unsigned i = 0; i < buffers_; ++i) {
      auto* source = plane(read, i) + offset_ * format_.mBytesPerFrame;
      std::memcpy(out->mBuffers[i].mData, source, length);
      wipe(source, length);
    }
    offset_ += count;
    if (offset_ == frames_[read % kSlots]) {
      offset_ = 0;
      read_.store(read + 1, std::memory_order_release);
    }
    return count;
  }

  void scrub() { wipe(bytes_.data(), bytes_.size()); }
  ~InputQueue() { scrub(); }

 private:
  uint8_t* plane(size_t slot, unsigned index) {
    return bytes_.data() + slot % kSlots * slotBytes_ + index * planeBytes_;
  }

  void copyFromTap(AVAudioPCMBuffer* buffer) {
    const auto* layout = buffer.format.streamDescription;
    const auto* input = buffer.audioBufferList;
    const unsigned count = buffer.frameLength;
    if (!count) return;
    if (layout->mSampleRate != format_.mSampleRate || layout->mFormatID != format_.mFormatID ||
        layout->mFormatFlags != format_.mFormatFlags || layout->mChannelsPerFrame != format_.mChannelsPerFrame ||
        layout->mBytesPerFrame != format_.mBytesPerFrame || input->mNumberBuffers != buffers_) {
      error_.store(End::Lost);
      return;
    }
    const auto written = written_.load(std::memory_order_relaxed);
    const size_t free = kSlots - (written - read_.load(std::memory_order_acquire));
    if (count > free * kSlotFrames) {
      error_.store(End::Failed);
      return;
    }
    for (unsigned i = 0; i < buffers_; ++i) {
      const auto& data = input->mBuffers[i];
      if (!data.mData || data.mDataByteSize < count * format_.mBytesPerFrame) {
        error_.store(End::Lost);
        return;
      }
    }
    size_t slot = written;
    for (unsigned offset = 0; offset < count; ++slot) {
      const unsigned frames = std::min(count - offset, kSlotFrames);
      const size_t length = frames * format_.mBytesPerFrame;
      for (unsigned i = 0; i < buffers_; ++i) {
        const auto* source = static_cast<const uint8_t*>(input->mBuffers[i].mData);
        std::memcpy(plane(slot, i), source + offset * format_.mBytesPerFrame, length);
      }
      frames_[slot % kSlots] = frames;
      offset += frames;
    }
    written_.store(slot, std::memory_order_release);
  }

  const AudioStreamBasicDescription format_;
  const unsigned buffers_;
  const unsigned planeBytes_;
  const size_t slotBytes_;
  std::vector<uint8_t> bytes_;
  std::array<unsigned, kSlots> frames_{};
  std::atomic<size_t> read_{0}, written_{0};
  unsigned offset_ = 0;
  std::atomic<bool> accepting_{true}, writing_{false};
  std::atomic<End> error_{End::Running};
};

bool usable(AVAudioFormat* format) {
  const auto* layout = format.streamDescription;
  if (!layout || !std::isfinite(layout->mSampleRate) || layout->mSampleRate <= 0 ||
      layout->mFramesPerPacket != 1 || !layout->mChannelsPerFrame || !layout->mBytesPerFrame) return false;
  const unsigned buffers = format.isInterleaved ? 1 : layout->mChannelsPerFrame;
  // Bound owned storage even for unusual multichannel hardware.
  return uint64_t(buffers) * layout->mBytesPerFrame <= 512;
}

void wipeBuffer(AVAudioPCMBuffer* buffer) {
  if (!buffer) return;
  buffer.frameLength = buffer.frameCapacity;
  const auto* list = buffer.audioBufferList;
  for (unsigned i = 0; i < list->mNumberBuffers; ++i) {
    wipe(list->mBuffers[i].mData, list->mBuffers[i].mDataByteSize);
  }
  buffer.frameLength = 0;
}

void convert(Capture& capture, InputQueue& queue, AVAudioConverter* converter,
             AVAudioPCMBuffer* input, AVAudioPCMBuffer* output, bool flushing) {
  auto* source = &queue;
  while (capture.maySendAudio()) {
    output.frameLength = 0;
    const auto status = [converter convertToBuffer:output error:nullptr
       withInputFromBlock:^AVAudioBuffer*(AVAudioPacketCount packets, AVAudioConverterInputStatus* status) {
      if (source->copyTo(input, std::min(packets, input.frameCapacity))) {
        *status = AVAudioConverterInputStatus_HaveData;
        return input;
      }
      *status = flushing ? AVAudioConverterInputStatus_EndOfStream : AVAudioConverterInputStatus_NoDataNow;
      return nil;
    }];
    if (status == AVAudioConverterOutputStatus_Error) {
      capture.request(End::Failed);
      return;
    }
    capture.emit(output);
    if (status == AVAudioConverterOutputStatus_HaveData && !output.frameLength) {
      capture.request(End::Failed);
      return;
    }
    if (status != AVAudioConverterOutputStatus_HaveData) {
      if (flushing && (status != AVAudioConverterOutputStatus_EndOfStream || queue.pending())) {
        capture.request(End::Failed);
      }
      return;
    }
  }
}


ProxyExit proxyForSettings(NSURL* url, NSDictionary* settings) {
  if (!settings) return ProxyReadFailed;
  // Treat automatic configuration as unresolved without evaluating or retrieving it.
  for (NSString* key in @[@"ProxyAutoConfigEnable", @"ProxyAutoDiscoveryEnable"]) {
    id value = settings[key];
    if (value && ![value isKindOfClass:NSNumber.class]) return ProxyReadFailed;
    if ([value boolValue]) return ProxyUnsupported;
  }
  id pac = settings[@"ProxyAutoConfigURLString"];
  if (pac && ![pac isKindOfClass:NSString.class]) return ProxyReadFailed;
  if ([pac length]) return ProxyUnsupported;

  NSArray* proxies = CFBridgingRelease(CFNetworkCopyProxiesForURL((__bridge CFURLRef)url, (__bridge CFDictionaryRef)settings));
  if (!proxies.count) return ProxyReadFailed;
  for (id entry in proxies) {
    if (![entry isKindOfClass:NSDictionary.class]) return ProxyReadFailed;
    id type = entry[(__bridge NSString*)kCFProxyTypeKey];
    if (![type isKindOfClass:NSString.class]) return ProxyReadFailed;
    if (![type isEqual:(__bridge NSString*)kCFProxyTypeNone]) return ProxyUnsupported;
  }
  return Direct;
}

ProxyExit proxyForSnapshot(NSURL* url, NSDictionary* settings) {
  const auto global = proxyForSettings(url, settings);
  if (global != Direct) return global;
  // An HTTPS URL without an interface binding could use a scoped service.
  // Apply CFNetwork's URL and exception rules to each scope the OS returned.
  id scoped = settings[@"__SCOPED__"];
  if (scoped && ![scoped isKindOfClass:NSDictionary.class]) return ProxyReadFailed;
  for (id scope in scoped) {
    id configuration = scoped[scope];
    if (![configuration isKindOfClass:NSDictionary.class]) return ProxyReadFailed;
    const auto decision = proxyForSettings(url, configuration);
    if (decision != Direct) return decision;
  }
  return Direct;
}

NSURL* httpsURL(const char* text) {
  NSURL* url = [NSURL URLWithString:[NSString stringWithUTF8String:text]];
  return [url.scheme isEqualToString:@"https"] && url.host.length && !url.user && !url.password ? url : nil;
}

ProxyExit systemProxy(const char* text) {
  NSURL* url = httpsURL(text);
  if (!url) return ProxyReadFailed;
  NSDictionary* settings = CFBridgingRelease(CFNetworkCopySystemProxySettings());
  return proxyForSnapshot(url, settings);
}

#ifdef VOICE_TEST_BACKEND
bool proxyFixtures() {
  NSURL* url = httpsURL("https://www.unodetech.xyz/v1/realtime?intent=transcription&model=gpt-live-transcribe");
  NSDictionary* proxy = @{@"HTTPSEnable": @1, @"HTTPSProxy": @"proxy.invalid", @"HTTPSPort": @443};
  NSMutableDictionary* bypass = [proxy mutableCopy];
  bypass[@"ExceptionsList"] = @[@"*.unodetech.xyz"];
  return proxyForSnapshot(url, @{}) == Direct &&
    proxyForSnapshot(url, proxy) == ProxyUnsupported &&
    proxyForSnapshot(url, bypass) == Direct &&
    proxyForSnapshot(url, @{@"ProxyAutoConfigURLString": @"https://pac.invalid/file.pac"}) == ProxyUnsupported &&
    proxyForSnapshot(url, @{@"ProxyAutoConfigEnable": @1}) == ProxyUnsupported &&
    proxyForSnapshot(url, @{@"ProxyAutoDiscoveryEnable": @1}) == ProxyUnsupported &&
    proxyForSnapshot(url, @{@"__SCOPED__": @{@"fixture": proxy}}) == ProxyUnsupported &&
    proxyForSnapshot(url, @{@"__SCOPED__": @{@"fixture": bypass}}) == Direct &&
    proxyForSnapshot(url, @{@"__SCOPED__": @{@"fixture": @{@"ProxyAutoDiscoveryEnable": @1}}}) == ProxyUnsupported &&
    proxyForSnapshot(url, nil) == ProxyReadFailed &&
    proxyForSnapshot(url, @{@"ProxyAutoDiscoveryEnable": @"invalid"}) == ProxyReadFailed;
}
#else
bool defaultInput(AudioDeviceID& device) {
  const AudioObjectPropertyAddress property{
    kAudioHardwarePropertyDefaultInputDevice, kAudioObjectPropertyScopeGlobal, 0, // main element
  };
  UInt32 size = sizeof(device);
  return AudioObjectGetPropertyData(kAudioObjectSystemObject, &property, 0, nullptr, &size, &device) == kAudioHardwareNoError &&
    size == sizeof(device);
}

int microphonePermission(bool ask) {
  const auto status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
  if (status != AVAuthorizationStatusAuthorized && status != AVAuthorizationStatusNotDetermined) return static_cast<int>(End::Denied);
  if (status == AVAuthorizationStatusNotDetermined) {
    if (!ask) return 16;
    const pid_t parent = getppid();
    if (parent <= 1) return static_cast<int>(End::Cancelled);
    const auto deadline = Clock::now() + 125s;
    dispatch_semaphore_t response = dispatch_semaphore_create(0);
    __block BOOL allowed = NO;
    [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
      allowed = granted;
      dispatch_semaphore_signal(response);
    }];
    while (dispatch_semaphore_wait(response, dispatch_time(DISPATCH_TIME_NOW, 250 * NSEC_PER_MSEC))) {
      if (getppid() != parent || Clock::now() >= deadline) return static_cast<int>(End::Cancelled);
    }
    if (getppid() != parent || Clock::now() >= deadline) return static_cast<int>(End::Cancelled);
    if (!allowed) return static_cast<int>(End::Denied);
  }
  AudioDeviceID device = kAudioObjectUnknown;
  if (!defaultInput(device)) return static_cast<int>(End::Unavailable);
  return device == kAudioObjectUnknown ? static_cast<int>(End::Missing) : 0;
}
#endif

void record(Capture& capture) {
  @autoreleasepool {
    AVAudioPCMBuffer *input = nil, *output = nil;
    AVAudioConverter* converter = nil;
    std::shared_ptr<InputQueue> queue;
#ifdef VOICE_TEST_BACKEND
    AVAudioPCMBuffer* synthetic = nil;
    const bool flood = std::getenv("UNODE_VOICE_TEST_FLOOD") != nullptr;
    const bool overflow = std::getenv("UNODE_VOICE_TEST_INPUT_OVERFLOW") != nullptr;
    const bool finite = std::getenv("UNODE_VOICE_TEST_FINITE") != nullptr;
    bool fed = false;
    auto nextPacket = Clock::now();
#else
    AVAudioEngine* engine = nil;
    AVAudioInputNode* node = nil;
    id observer = nil;
    bool tap = false;
    AudioDeviceID device = kAudioObjectUnknown;
    const auto changed = std::make_shared<std::atomic<bool>>(false);
    auto nextDeviceCheck = Clock::now();
#endif
    @try {
      do {
        if (capture.end != End::Running) break;
#ifdef VOICE_TEST_BACKEND
        AVAudioFormat* format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:8000 channels:2];
#else
        if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] != AVAuthorizationStatusAuthorized) {
          capture.request(End::Denied);
          break;
        }
        if (!defaultInput(device)) break;
        if (device == kAudioObjectUnknown) {
          capture.request(End::Missing);
          break;
        }
        engine = [[AVAudioEngine alloc] init];
        node = engine.inputNode;
        AVAudioFormat* format = [node outputFormatForBus:0];
#endif
        if (!usable(format)) break;
        AVAudioFormat* pcm = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatInt16
                                                            sampleRate:kRate channels:1 interleaved:NO];
        converter = [[AVAudioConverter alloc] initFromFormat:format toFormat:pcm];
        input = [[AVAudioPCMBuffer alloc] initWithPCMFormat:format frameCapacity:kSlotFrames];
        output = [[AVAudioPCMBuffer alloc] initWithPCMFormat:pcm frameCapacity:kOutputFrames];
        if (!converter || !input || !output) break;
        if (format.channelCount > 1) converter.downmix = YES;
        converter.primeMethod = AVAudioConverterPrimeMethod_Normal;
        queue = std::make_shared<InputQueue>(format);
#ifdef VOICE_TEST_BACKEND
        synthetic = [[AVAudioPCMBuffer alloc] initWithPCMFormat:format frameCapacity:(finite ? 640 : 80)];
        if (!synthetic) break;
        synthetic.frameLength = synthetic.frameCapacity;
        for (unsigned ch = 0; ch < format.channelCount; ++ch) {
          std::fill_n(synthetic.floatChannelData[ch], synthetic.frameLength, 0.25f);
        }
#else
        observer = [NSNotificationCenter.defaultCenter addObserverForName:AVAudioEngineConfigurationChangeNotification
            object:engine queue:nil usingBlock:^(NSNotification* notification) {
          (void)notification;
          changed->store(true);
        }];
        if (capture.end != End::Running) break;
        [node installTapOnBus:0 bufferSize:1024 format:nil block:^(AVAudioPCMBuffer* buffer, AVAudioTime* time) {
          (void)time;
          queue->push(buffer);
        }];
        tap = true;
        if (capture.end != End::Running || ![engine startAndReturnError:nullptr]) break;
        AudioDeviceID current;
        if (changed->load() || !defaultInput(current) || current != device) {
          capture.request(End::Lost);
          break;
        }
#endif
        if (!capture.ready()) break;
        while (capture.end == End::Running) {
          @autoreleasepool {
            const auto now = Clock::now();
#ifdef VOICE_TEST_BACKEND
            if (overflow && !fed) {
              for (unsigned slot = 0; slot <= kSlots; ++slot) queue->push(synthetic);
              fed = true;
            } else if ((finite && !fed) || (!finite && (flood || now >= nextPacket))) {
              queue->push(synthetic);
              fed = true;
              nextPacket = now + 10ms;
            }
#else
            if (changed->load() || !engine.isRunning) capture.request(End::Lost);
            if (now >= nextDeviceCheck) {
              AudioDeviceID current;
              if (!defaultInput(current) || current != device) capture.request(End::Lost);
              nextDeviceCheck = now + 100ms;
            }
#endif
            if (queue->error() != End::Running) capture.request(queue->error());
            if (queue->pending()) convert(capture, *queue, converter, input, output, false);
          }
          if (capture.end == End::Running) std::this_thread::sleep_for(2ms);
        }
      } while (false);
      if (capture.end == End::Running) capture.request(End::Unavailable);
    } @catch (NSException* exception) {
      (void)exception;
      capture.request(capture.readyAt.load() == Clock::time_point{} ? End::Unavailable : End::Lost);
    } @finally {
#ifdef VOICE_TEST_BACKEND
      // Model a final tap callback after Stop and before closing the input queue.
      if (finite && fed && capture.end == End::Stop) {
        synthetic.frameLength = 320;
        for (unsigned ch = 0; ch < synthetic.format.channelCount; ++ch) {
          std::fill_n(synthetic.floatChannelData[ch], synthetic.frameLength, 0.5f);
        }
        queue->push(synthetic);
      }
#endif
      if (queue) queue->close();
#ifndef VOICE_TEST_BACKEND
      @try {
        if (capture.end == End::Stop && capture.readyAt.load() != Clock::time_point{}) {
          AudioDeviceID current;
          if (changed->load() || !engine.isRunning || !defaultInput(current) || current != device) {
            capture.request(End::Lost);
          }
        }
        if (observer) [NSNotificationCenter.defaultCenter removeObserver:observer];
        [engine stop];
        if (tap) [node removeTapOnBus:0];
        [engine reset];
        if (engine.isRunning) capture.end.store(End::Failed);
      } @catch (NSException* exception) {
        (void)exception;
        // Device cleanup cannot be certified, even if Cancel already won.
        capture.end.store(End::Failed);
      }
      node = nil;
      engine = nil;
#endif
      if (queue && queue->error() != End::Running) capture.request(queue->error());
    }
    @try {
      if (capture.end == End::Stop && capture.readyAt.load() != Clock::time_point{}) {
        convert(capture, *queue, converter, input, output, true);
      }
    } @catch (NSException* exception) {
      (void)exception;
      capture.request(End::Failed);
    } @finally {
      // Scrub the queue even if AVFoundation still owns a copy of the tap block.
      if (queue) queue->scrub();
      queue.reset();
      wipeBuffer(input);
      wipeBuffer(output);
#ifdef VOICE_TEST_BACKEND
      wipeBuffer(synthetic);
#endif
      [converter reset];
    }
  }
}
} // namespace

int main(int argc, char** argv) {
  constexpr int failure = static_cast<int>(End::Failed);
  @autoreleasepool {
    @try {
      if (argc == 3 && !std::strcmp(argv[1], "--proxy")) return systemProxy(argv[2]);
#ifdef VOICE_TEST_BACKEND
      if (argc == 2 && !std::strcmp(argv[1], "--proxy-fixtures")) return proxyFixtures() ? 0 : ProxyReadFailed;
#else
      if (argc == 2 && !std::strcmp(argv[1], "--check-input")) return microphonePermission(false);
      if (argc == 2 && !std::strcmp(argv[1], "--authorize")) return microphonePermission(true);
#endif
    } @catch (NSException* exception) {
      (void)exception;
      return argc == 3 ? ProxyReadFailed : failure;
    }
  }
  unsigned samples, bytes, ms, parent;
  if (argc != 6 || !sessionId(argv[1]) || !number(argv[2], 960000, samples) ||
      !number(argv[3], 1920000, bytes) || bytes < 2 || !number(argv[4], 60000, ms) ||
      !number(argv[5], std::numeric_limits<pid_t>::max(), parent) || parent <= 1 ||
      static_cast<pid_t>(parent) != getppid() || !nonblocking(STDIN_FILENO) || !nonblocking(STDOUT_FILENO) ||
      signal(SIGPIPE, SIG_IGN) == SIG_ERR) return failure;
  Capture capture{argv[1], std::min(samples, bytes / 2), std::chrono::milliseconds(ms), static_cast<pid_t>(parent)};
  try {
    std::thread watchdog(supervise, std::ref(capture));
    try {
      record(capture);
    } catch (...) {
      capture.end.store(End::Failed);
    }
    capture.finished.store(true);
    watchdog.join();
  } catch (...) { return failure; }

  if (getppid() != capture.parent) return static_cast<int>(End::Cancelled);
  const auto reason = capture.end.load();
  if (reason == End::Cancelled) return send(Released) ? static_cast<int>(reason) : failure;
  if ((reason == End::Stop || reason == End::Cap) && capture.readyAt.load() != Clock::time_point{}) {
    return send(reason == End::Cap ? Cap : Released) ? 0 : failure;
  }
  return reason >= End::Denied ? static_cast<int>(reason) : failure;
}
