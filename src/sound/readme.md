# Sound

`core` is the part of ALSA that sound drivers need, laid out like `sound/core` in Linux. The `snd` module sets it up.
A driver makes a `SoundCard`, adds devices like `Pcm` and `RawMidi` to it, and then registers the card.

| Node                    | What it is                                |
| ----------------------- | ----------------------------------------- |
| `/dev/snd/controlC<c>`  | what is on a card, and its volume         |
| `/dev/snd/pcmC<c>D<d>p` | sound to play, as samples                 |
| `/dev/snd/pcmC<c>D<d>c` | sound to record, as samples               |
| `/dev/snd/midiC<c>D<d>` | a raw MIDI device, as a stream of bytes   |
| `/sys/class/sound`      | cards and their devices                   |
| `/proc/asound`          | cards and their devices, by number and id |

There can be 8 cards, with the device numbers Linux gives them without `CONFIG_SND_DYNAMIC_MINORS`.

Programs that use alsa-lib or tinyalsa work with the PCM devices without any changes.
The buffer of a PCM device can be mapped, but only all of it, once, and shared. The pages with its status and pointers can't be,
so programs use `SNDRV_PCM_IOCTL_SYNC_PTR` for those.

## Web Audio

The `snd_webaudio` module makes a card that plays and records with the Web Audio API. 8 programs can play and 8 can record at once.
Samples are moved by the audio thread, so what a program wrote is played even while the page is busy.

Browsers don't play anything until the user does something with the page. Until then, a program that plays sound waits,
and it goes on by itself after the first click or key press.

The browser asks for the microphone when a program sets up a device to record. To ask before that:

```ts
import { request_microphone_access } from '@zenfs/linux';

button.onclick = () => request_microphone_access();
```

Writing an empty line to `/sys/devices/platform/webaudio/request` does the same.

The audio thread needs shared memory, which browsers only allow on pages that are [cross-origin isolated](https://developer.mozilla.org/docs/Web/API/Window/crossOriginIsolated).
It also has a script of its own. If you use a bundler that doesn't handle `new URL('./pcm_worklet.js', import.meta.url)`, add `@zenfs/linux/sound/webaudio/pcm_worklet` as an entry point
and put the result next to the script that has `@zenfs/linux` in it, as `pcm_worklet.js`.

## Web MIDI

The `snd_webmidi` module makes a card for each instrument. An input and an output with the same name and manufacturer
are taken to be one instrument, which has both on `midiC<c>D0`. Any other port gets a card of its own.

If the page already has permission, instruments are there from the start. Otherwise it has to be asked for:

```ts
import { request_midi_access } from '@zenfs/linux';

button.onclick = () => request_midi_access({ sysex: true });
```

Writing to `/sys/devices/platform/webmidi/request` does the same. What is written is `sysex` or an empty line.

System exclusive messages need that extra permission. Without it, writing one fails with `EPERM`, and the browser
leaves out the ones an instrument sends. One is only sent once all of it is written.
