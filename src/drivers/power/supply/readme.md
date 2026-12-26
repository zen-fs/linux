# Power supplies

`PowerSupply` is Linux's `power_supply` class. A driver describes a supply by how to get each property it has,
and only those properties show up in `/sys/class/power_supply/<name>` and in uevents.

## Battery Status API

The `webbattery` module is built in. It needs no permission, only a browser with `navigator.getBattery`.

| Supply | Type    | Properties                                                                                              |
| ------ | ------- | ------------------------------------------------------------------------------------------------------- |
| `BAT0` | Battery | `status`, `present`, `capacity`, `capacity_level`, `time_to_empty_now`, `time_to_full_now`, and `scope` |
| `AC`   | Mains   | `online`                                                                                                |

Reading a time that the browser doesn't know fails with `ENODATA`.

A browser reports a device without a battery the same way as one that is full and plugged in.
`BAT0` is added once the browser reports anything else, and stays from then on.
