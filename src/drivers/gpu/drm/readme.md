# Direct Rendering Manager

This is the part of `drivers/gpu/drm` that a driver without a display needs. A driver describes itself with a `DrmDriver`, and makes
a `DrmDevice` for each card. Programs use `drm.h` like on Linux.

| Path                        | What it is                                                          |
| --------------------------- | ------------------------------------------------------------------- |
| `/dev/dri/renderD<128 + n>` | what anyone can render with                                         |
| `/dev/dri/card<n>`          | the same, and what will control the display. Only root can open it. |
| `/sys/class/drm`            | the nodes, which are under the device of the card                   |
| `/sys/class/drm/version`    | always `drm 1.1.0 20060810`                                         |

| ioctls                                                   |                                                            |
| -------------------------------------------------------- | ---------------------------------------------------------- |
| `VERSION`, `GET_CAP`, `SET_CLIENT_NAME`                  |                                                            |
| `SET_VERSION`, `GET_UNIQUE`, `SET_CLIENT_CAP`            | only on `card<n>`. There are no client capabilities.       |
| `GEM_CLOSE`                                              |                                                            |
| `PRIME_HANDLE_TO_FD`, `PRIME_FD_TO_HANDLE`               | only for memory of the same card                           |
| `SYNCOBJ_{CREATE,DESTROY,WAIT,RESET,SIGNAL}`             |                                                            |
| `SYNCOBJ_{TIMELINE_WAIT,TIMELINE_SIGNAL,QUERY,TRANSFER}` |                                                            |
| `SYNCOBJ_{HANDLE_TO_FD,FD_TO_HANDLE}`                    | also with `SYNC_FILE`, for a descriptor that can be polled |

Everything about displays fails with `EOPNOTSUPP`, or `EACCES` on a render node. `SYNCOBJ_EVENTFD` and `GEM_FLINK` aren't there.

A PRIME descriptor can't be mapped itself. Turn it into a handle and map that.

A structure can be smaller or bigger than the one here, like Linux allows: what is missing is zero, and what is unknown is left alone.
