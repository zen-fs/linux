# USB

Two built-in modules make up USB:

- `usbcore` is the USB subsystem: `/sys/bus/usb`, the drivers for interfaces, and the device nodes in `/dev/bus/usb`
- `webusb` is a host controller that gets its devices from WebUSB. It does nothing on a host without WebUSB.

## Devices

Devices the page already has permission for show up by themselves. For others the user has to be asked, which
browsers only allow while the page is handling something the user did:

```ts
import { request_usb_device } from '@zenfs/linux';

button.onclick = () => request_usb_device([{ vendorId: 0x1209 }]);
```

Writing to `/sys/devices/platform/webusb/request` does the same thing. It takes filters separated by spaces, or an
empty line for every device. A filter is a list of attributes the way sysfs writes them, separated by commas:

```sh
echo idVendor=1209,idProduct=0001 bInterfaceClass=ff > /sys/devices/platform/webusb/request
```

The attributes are `idVendor`, `idProduct`, `bInterfaceClass`, `bInterfaceSubClass`, `bInterfaceProtocol` and `serial`.

## Drivers

A driver is bound to interfaces, using the same kind of table Linux uses:

```ts
import { usb_transfer, UsbDriver } from '@zenfs/linux';

const driver = new UsbDriver({
	name: 'example',
	id_table: [{ idVendor: 0x1209, bInterfaceClass: 0xff }],
	probe: usb_interface => usb_interface.cur_altsetting.endpoints.length > 0,
	disconnect: usb_interface => {},
});

driver.register();
```

The device is open and the interface is claimed from before `probe` until after `disconnect`.

## Device nodes

`/dev/bus/usb/<bus>/<device>` has the ioctls from `<linux/usbdevice_fs.h>`, which `@zenfs/linux/uapi/usb` has the numbers and types for.

- The `USBDevice` is open while something has the node open for writing, or a driver is bound.
- WebUSB doesn't let pages claim some kinds of interfaces, like HID and mass storage. Claiming one fails with `EBUSY`.
- WebUSB can't cancel a transfer. Data that arrives for an `IN` transfer that timed out or was discarded goes to the next one instead.
  An `OUT` transfer that timed out or was discarded may still reach the device.
- Descriptors are put together from what WebUSB says until the device has been open, so some fields are 0 and class-specific descriptors are missing.
