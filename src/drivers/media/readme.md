# Media

`v4l2-core` is the part of Video for Linux that capture drivers need, laid out like `drivers/media/v4l2-core` in Linux, and
`common/videobuf2` has the buffers that frames go through. The `videodev` module sets them up. A driver makes a `VideoDevice`
out of what its hardware can do, and registers it as `/dev/video<n>` and `/sys/class/video4linux/video<n>`.

Programs can stream with buffers that they map (`V4L2_MEMORY_MMAP`) or that are memory of their own (`V4L2_MEMORY_USERPTR`), or `read` frames.
There is only the single-planar API, without DMA buffers, cropping or anything for output.

A buffer that is mapped is part of the program's own memory, since WebAssembly can't have it any other way. One that isn't mapped
is kept by the kernel until it is. If a program maps the same buffer twice, both get every frame, but not what is written to the other.

## Media Capture

The `webcam` module has a device for each camera that the page can use. If the page already has permission, they are there from the start.
Otherwise it has to be asked for:

```ts
import { request_camera_access } from '@zenfs/linux';

button.onclick = () => request_camera_access({ movement: true });
```

`movement` also asks for permission to pan, tilt and zoom, which Chromium has a separate one for.
Writing to `/sys/devices/platform/webcam/request` does the same. What is written is `movement` or an empty line.

A camera only runs while something streams or reads from it, and for a moment when asking for permission.
`VIDIOC_STREAMON` fails with `EACCES` if the page isn't allowed to use it anymore, and with `EBUSY` if another application is using it.

Browsers don't say which sizes a camera has, only how big its frames can be, so programs get a list of common ones up to that.
Frames that end up with another size are scaled and cropped. The formats are `YUYV`, `NV12`, `YU12`, and 32-bit colors
(`XR24`, `AR24`, `XB24`, `AB24`), which frames are converted to if they have to be.

Browsers also only say what else can be controlled once a camera has run. Until then a device doesn't have any controls.
What a program sets is kept while the camera isn't running.

| Control                                      | Browser property                       |
| -------------------------------------------- | -------------------------------------- |
| Brightness, contrast, saturation, sharpness  | the same names                         |
| White balance: automatic, temperature        | `whiteBalanceMode`, `colorTemperature` |
| Exposure: automatic, time in units of 100 µs | `exposureMode`, `exposureTime`         |
| Focus: automatic, distance                   | `focusMode`, `focusDistance`           |
| Pan, tilt (in arc seconds) and zoom          | `pan`, `tilt`, `zoom`                  |

Browsers without `MediaStreamTrackProcessor`, like Firefox, play the camera in a `<video>` that isn't on the page.
They stop doing that when nobody can see the page, so there are no frames then.
