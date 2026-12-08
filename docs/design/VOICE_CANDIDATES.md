# Free Voice Candidates

Research date: 2026-09-04.

Decision: Kokoro `bm_lewis` is the selected prototype voice.

No official source classifies these voices as baritones or as sounding like a particular actor. The ranking below is an audition shortlist for a calm British interface voice, not a claim about vocal range.

## Shortlist

| Rank | Engine and voice | Why audition it | Cost and license | Runtime |
| --- | --- | --- | --- | --- |
| 1 | Kokoro `bm_george` | Best first candidate for a restrained, mature interface voice | Free; model and weights are Apache-2.0 | Local CPU or GPU; 114 MB INT8 or 164 MB FP16 ONNX model plus 28 MB voice bundle |
| 2 | Kokoro `bm_fable` | Same high-quality engine, worth comparing for warmth and expression | Free; Apache-2.0 | Same shared Kokoro runtime |
| 3 | Kokoro `bm_lewis` | More training audio than the other British male Kokoro profiles; audition for steadiness | Free; Apache-2.0 | Same shared Kokoro runtime |
| 4 | Piper `en_GB-alan-medium` | Very fast local fallback with a single British speaker | Free; current Piper engine is GPL-3.0; verify the linked source voice terms | 63.2 MB ONNX, CPU-oriented, 22.05 kHz |
| 5 | Piper `en_GB-northern_english_male-medium` | Distinctly Northern alternative if neutral RP is not required | Free; current Piper engine is GPL-3.0 and voice data is CC-BY-SA-4.0 | 63.2 MB ONNX, CPU-oriented, 22.05 kHz |

Kokoro also includes `bm_daniel`. Its official quality estimate is lower than `bm_fable` and `bm_george`, so it is a secondary audition rather than a first choice.

## Recommendation

Prototype with Kokoro ONNX and `bm_lewis`. Start at speed `0.95`, then test `0.90` and `1.00` against the same Jarvis phrases before fixing the default; changing speed can matter as much as changing voice.

Keep `en_GB-alan-medium` as a low-latency fallback candidate. Do not blend or fine-tune the stock voice toward a real person.

## Audition Links

- [Official Kokoro demo](https://huggingface.co/spaces/hexgrad/Kokoro-TTS)
- [Kokoro voice catalog](https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md)
- [Kokoro model files](https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.1)
- [Official Piper sample browser](https://rhasspy.github.io/piper-samples/demo.html)
- [Piper Alan files and samples](https://huggingface.co/rhasspy/piper-voices/tree/main/en/en_GB/alan/medium)
- [Piper Northern English male files and samples](https://huggingface.co/rhasspy/piper-voices/tree/main/en/en_GB/northern_english_male/medium)

Suggested audition text:

> Good evening. The Planner repository is on the feature routing branch. There are three modified files, and the test task is still running. Would you like me to open the conversation?

Also test short responses, numbers, paths, acronyms, and interruptions. Kokoro's model card warns that its voices can be weaker below 10-20 tokens, which matters for terse status replies.

## Sources And Caveats

- [Kokoro model card](https://huggingface.co/hexgrad/Kokoro-82M) identifies the model as 82 million parameters with Apache-2.0 weights suitable for personal or production deployment.
- [Kokoro voice catalog](https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md) lists British male IDs `bm_daniel`, `bm_fable`, `bm_george`, and `bm_lewis`. Its grades estimate source quality and training quantity, not timbre: `bm_fable` and `bm_george` receive the strongest British male quality estimate, while `bm_lewis` has the most associated audio.
- [kokoro-onnx](https://github.com/thewh1teagle/kokoro-onnx) is MIT-licensed and supports CPU and GPU inference. Its model remains Apache-2.0. The v1.0 release publishes 326 MB FP32, 164 MB FP16, and 114 MB INT8 models plus a 28 MB voice bundle.
- [Piper](https://github.com/OHF-Voice/piper1-gpl) is an actively maintained GPL-3.0 local neural TTS engine. The original MIT `rhasspy/piper` repository was archived in 2025 and points to this continuation.
- [Piper Alan model card](https://huggingface.co/rhasspy/piper-voices/raw/main/en/en_GB/alan/medium/MODEL_CARD) identifies one British speaker, medium quality, and 22.05 kHz output, but delegates the dataset license to its upstream Mimic 3 source. Verify that source before redistributing the model.
- [Piper Northern English male model card](https://huggingface.co/rhasspy/piper-voices/raw/main/en/en_GB/northern_english_male/medium/MODEL_CARD) identifies one speaker and CC-BY-SA-4.0 source data.
- eSpeak NG and MaryTTS DFKI Spike are fully local fallbacks, but their synthesis is substantially less natural than Kokoro or Piper. They are not leading candidates for the intended persona.
