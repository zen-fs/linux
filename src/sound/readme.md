# Sound

`core` is the part of ALSA that sound drivers need, laid out like `sound/core` in Linux. The `snd` module sets it up.
A driver makes a `SoundCard`, adds devices like `RawMidi` to it, and then registers the card.

| Node                    | What it is                                |
| ----------------------- | ----------------------------------------- |
| `/dev/snd/controlC<c>`  | what is on a card, without any elements   |
| `/dev/snd/midiC<c>D<d>` | a raw MIDI device, as a stream of bytes   |
| `/sys/class/sound`      | cards and their devices                   |
| `/proc/asound`          | cards and their devices, by number and id |

There can be 8 cards, with the device numbers Linux gives them without `CONFIG_SND_DYNAMIC_MINORS`.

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
