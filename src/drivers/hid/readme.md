# HID

The `hid`, `hid_generic` and `webhid` modules are built in, so nothing needs to be done to use them.

- **`hid`** is the bus (`/sys/bus/hid`) and hidraw (`/dev/hidraw<n>`)
- **`hid_generic`** drives every device that has no driver of its own
- **`webhid`** finds devices with the [WebHID API](https://wicg.github.io/webhid/) and moves their reports. It does nothing on a host without the API.

A driver is a `HidDriver` with an `id_table`. `hid-generic` lets go of a device when a driver for it is registered.
A transport is a `HidLowLevelDriver`, which `hid_add_device` puts on the bus by way of a `HidDevice`.

## Getting devices

Devices the page already has permission for are found when the module loads, and are plugged and unplugged as the browser says so.
Anything else has to be picked by the user, because of a click or another gesture:

```ts
import { request_hid } from '@zenfs/linux';

button.onclick = async () => {
	const [device] = await request_hid({ filters: [{ vendorId: 0x046d }] });
	console.log(device.hidraw?.name); // hidraw0
};
```

Writing to `/sys/devices/platform/webhid/request` does the same. Each line is a filter, and an empty line means any device.
A filter is made of `vendor`, `product`, `usage_page` and `usage`, in hexadecimal:

```sh
echo "vendor=046d product=c52b" > /sys/devices/platform/webhid/request
```

## What WebHID doesn't say

Each `HIDDevice` is one HID device, which is one interface of the hardware. Hardware with several shows up as several, with nothing to tell that they belong together.

- WebHID has no report descriptor, only what the browser parsed from it. The one here is rebuilt from that. It is **equivalent, not byte-identical**: the reports, fields and collections are the same, but how they are written down is not. Reports the browser hides, strings and designators are missing.
- The bus is always USB (`0003`), even for Bluetooth devices. The version is 0 and there is no serial number.
- Only feature reports can be requested. `HIDIOCGINPUT`, `HIDIOCSINPUT` and `HIDIOCGOUTPUT` fail with `EINVAL`.

A `HIDDevice` is open for as long as one of its files is. Opening one the page has open fails with `EBUSY`.
