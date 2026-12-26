# Serial ports

The `webserial` module is built in. It gives every serial port the page may use a `/dev/ttyS<n>` node (4:64 to 4:191), using the Web Serial API.
Without that API the module loads and does nothing.

- `serial_core.ts` is what any driver for serial ports builds on
- `web_serial.ts` is the driver for the Web Serial API

Ports the user already allowed are there from the start, and come and go as they are plugged in and out.
The browser has to ask the user about any other port, which only works from a user gesture:

```ts
import { request_serial_port } from '@zenfs/linux';

button.onclick = async () => {
	const tty = await request_serial_port({ filters: [{ usbVendorId: 0x2341 }] });
	console.log('/dev/' + tty.name);
};
```

Writing to `/sys/devices/platform/webserial/request` does the same. What is written is a list of filters separated by spaces, which can be empty.
A filter is a USB vendor (`2341`), a USB vendor and product (`2341:0043`) or the UUID of a Bluetooth service class.

## Settings

A line starts at 9600 baud with 8 data bits, no parity and 1 stop bit. The port is opened with its first open file and closed with the last.

The API can't change the settings of an open port, so changing them closes it and opens it again:
everything written before is sent first, input is taken until there is a pause in it, and DTR and RTS are set again afterwards.
A device that resets when DTR changes can notice this.

There are only 7 or 8 data bits, and no mark or space parity. Settings the port can't do are replaced with ones it can, so read them back.
