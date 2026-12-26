# Sockets

`socket.ts` is the socket layer: it gives sockets descriptors and passes what is done with them on to their protocol.
A protocol family is added with `sock_register`. Its `create` gives a new socket its `ops` (`struct proto_ops`) and its `sk`.
Anything a protocol leaves out fails with `EOPNOTSUPP`.

Addresses, options and control data are the bytes of the structures Linux has for them.
On the calling side, `uapi/net` has the calls and `uapi/socket` has the constants.

| Family         | Protocol        | Types                                         |
| -------------- | --------------- | --------------------------------------------- |
| `AF_UNIX`      |                 | `SOCK_STREAM`, `SOCK_DGRAM`, `SOCK_SEQPACKET` |
| `AF_BLUETOOTH` | `BTPROTO_L2CAP` | `SOCK_SEQPACKET`                              |

## Limitations

There is no `sendmmsg` or `recvmmsg`.

## Unix

Sockets can be bound to files or abstract names, and pass descriptors (`SCM_RIGHTS`) and credentials (`SCM_CREDENTIALS`) to each other.
Two sockets that are only in messages to each other are never closed, since nothing looks for them.
There is no `MSG_OOB`.

## Bluetooth

The `bluetooth` module has the sockets and `/sys/class/bluetooth`. Controllers come from drivers, which register a `HciDev`.

Only the ATT channel (4) of an LE device can be connected to, which is what GATT clients use. As on Linux, the socket has to be bound to the channel first.
Connecting to a PSM is refused, and `listen` works but nothing ever connects.

The only security level is `BT_SECURITY_LOW`, as there is no way for a driver to ask for encryption or to say whether there is any.
