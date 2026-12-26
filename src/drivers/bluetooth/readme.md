# Web Bluetooth

The `webbluetooth` module is built in. While the browser has Bluetooth turned on, it is the controller `/sys/class/bluetooth/hci0`.

Web Bluetooth only does GATT, so the driver takes the place of the device's ATT server.
A program talks ATT over an L2CAP socket, the way BlueZ does, and each request turns into a call to Web Bluetooth.

## Devices

A page has to ask the user for each device, in response to something like a click:

```ts
import { request_bluetooth_device } from '@zenfs/linux';

button.onclick = async () => {
	const { address } = await request_bluetooth_device({ filters: [{ services: ['heart_rate'] }] });
};
```

A program can do the same by writing to `/sys/devices/platform/webbluetooth/request`, which only works if the page got a click recently.
It takes words separated by spaces:

- a service UUID, for devices that advertise it. With more than one, any of them will do.
- `optional=` and a service UUID, for a service to use without looking for it

A UUID can be 4, 8 or 32 digits, or a name that Web Bluetooth knows. Without anything to look for, every device is listed.

```sh
echo '180d optional=180f' > /sys/devices/platform/webbluetooth/request
```

A page can only use services that it asks for by their UUID, so `request` is the way to a device's own services.

### Finding devices

Programs find controllers and devices over a management socket, i.e. an `AF_BLUETOOTH` socket for `BTPROTO_HCI` that is bound to `HCI_CHANNEL_CONTROL`.
Its packets are in `@zenfs/linux/uapi/mgmt`.

Start Discovery reports the devices the page can already use, and then has the user pick one:

- It is rejected if the page didn't get a click recently.
- Discovery ends once the user picks a device or cancels. Only the device they pick is reported.
- Stopping discovery doesn't close the browser's prompt. A device picked after that is reported by the next discovery.
- Every service with a UUID from the Bluetooth SIG is asked for.

Start Service Discovery asks for a device with any of the services, which can then be used too.
It doesn't report devices the page can already use, since the browser doesn't say which services they advertise.
A minimum signal strength isn't supported.

Devices from earlier visits are only there if the browser has `getDevices`, which most have behind a flag.

Only commands that the browser makes possible are there, which Read Management Supported Commands lists. Other HCI channels aren't.
The browser doesn't say which version or manufacturer the controller has, so it is Bluetooth 4.0 from no manufacturer (`0xffff`).

### Addresses

Web Bluetooth hides the address of a device and gives the page an identifier instead, so the address is made up from that.
It is a static random address (`BDADDR_LE_RANDOM`), and stays the same for as long as the browser keeps the identifier.
It is not the address any other program or computer sees.

The address of the controller is hidden too, and is all zeros.

## Attributes

- **Only services the page asked for are there.** Others don't exist as far as a program can tell, and neither does anything on the [blocklist](https://github.com/WebBluetoothCG/registries/blob/master/gatt_blocklist.txt), like HID.
  After asking for more services, connect again to see them.
- **Handles are made up.** They stay the same until the page is reloaded, and after that if the same services are visible.
  A service that changed gets new ones.
- **Writing a Client Characteristic Configuration descriptor** starts or stops notifications. Reading one gives what was last written.
  One is added when a characteristic can notify but doesn't have the descriptor.
- **Notifications and indications** arrive as whichever the program asked for, no matter what the device sends.
- **Long writes** have to be of a whole value. Writes to several characteristics are done one after another.
- **Write commands** that are longer than what the browser negotiated with the device are lost. The MTU here is only between the program and the driver.
- Signed writes are ignored.

| Web Bluetooth              | ATT                            |
| -------------------------- | ------------------------------ |
| `InvalidStateError`        | Invalid Handle                 |
| `SecurityError`            | Insufficient Authorization     |
| `InvalidModificationError` | Invalid Attribute Value Length |
| anything else              | Unlikely Error                 |

If the page is already connected to a device it stays connected when the socket is closed. A device can only have one socket connected at a time.
