# Input

Input devices are split the way Linux splits them:

- **drivers** describe a device with an `InputDev` and report its events with `input_event`
- **the input core** (`input.ts`) drops events that change nothing and passes on the rest
- **handlers** do something with them, like `evdev` and `joydev`

| Module       | Provides                                                         |
| ------------ | ---------------------------------------------------------------- |
| `input_core` | `/sys/class/input`                                               |
| `evdev`      | `/dev/input/event<n>` (13:64+), with everything a device reports |
| `joydev`     | `/dev/input/js<n>` (13:0+), for joysticks and gamepads           |
| `gamepad`    | gamepads from the Gamepad API                                    |

All of them are built in.

## Gamepads

Browsers don't tell a page about a gamepad until one of its buttons is pressed, so that is when its nodes show up.
Gamepads are only polled while something has one of their nodes open.

Gamepads with the `standard` mapping report the events in Linux's `Documentation/input/gamepad.rst`.
Others report their buttons starting at `BTN_JOYSTICK` and their axes starting at `ABS_X`, in the order the browser has them.

Gamepads that can rumble have force feedback, which stops when the file that started it is closed.
