# اتصال موتور گفتار و درک مکالمه

این ماژول یک آداپتور بدون وابستگی اضافی برای APIهای سازگار با قالب OpenAI فراهم می‌کند:

- گفتار به متن: `POST /v1/audio/transcriptions`
- متن به گفتار: `POST /v1/audio/speech`
- تشخیص نیت: `POST /v1/chat/completions`

## پیکربندی

مقادیر زیر فقط در secret/environment سرور قرار می‌گیرند؛ هرگز در Git یا چت ثبت نشوند:

```dotenv
AI_API_BASE_URL=https://YOUR-AI-ENDPOINT
AI_API_KEY=SET_IN_SERVER_SECRET_STORE
AI_STT_MODEL=YOUR_PERSIAN_STT_MODEL
AI_TTS_MODEL=YOUR_PERSIAN_TTS_MODEL
AI_NLU_MODEL=YOUR_NLU_MODEL
AI_TIMEOUT_MS=30000
AI_MAX_AUDIO_BYTES=12582912
```

هر سه مدل و کلید باید با هم تنظیم شوند؛ پیکربندی ناقص هنگام startup رد می‌شود. URL غیر HTTPS فقط برای loopback پذیرفته می‌شود. پاسخ provider در خطاها log یا بازتاب داده نمی‌شود.

## نکته مهم درباره تماس زنده

این آداپتور فقط سه قابلیت AI را به رابط‌های برنامه متصل می‌کند. هنوز به‌تنهایی:
- صدای RTP تماس را دریافت نمی‌کند؛
- RTP/ExternalMedia را به Asterisk وصل نمی‌کند؛
- تماس را answer/bridge/handoff نمی‌کند؛
- شماره عمومی یا داخلی‌های متاما را تغییر نمی‌دهد.

برای اتصال زنده باید لایه ARI/ExternalMedia و تبدیل فریم‌های صوتی G.711 به WAV/PCM مناسب این API، به‌علاوه VAD و مدیریت قطع صحبت، نصب و آزمون شود. تا پیش از آزمون تماس واقعی، قابلیت پاسخ‌گویی هوشمند غیرفعال می‌ماند.

## انتخاب موتور فارسی

برای موتور محلی می‌توان Whisper/faster-whisper را برای STT و یک مدل فارسی TTS با مجوز تجاری روشن انتخاب کرد. مجوز و محدودیت هر وزن مدل باید جداگانه بررسی شود؛ «متن‌باز» بودن کد به‌تنهایی مجوز تجاری وزن مدل را ثابت نمی‌کند.
