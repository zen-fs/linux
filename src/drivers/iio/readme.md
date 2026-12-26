# Industrial I/O

`IIODevice` is Linux's `iio_dev`: `/sys/bus/iio/devices/iio:device<n>` with an attribute for everything there is to know about
each channel, and `/dev/iio:device<n>` for reading scans from its buffer.

```sh
cd /sys/bus/iio/devices/iio:device0
echo 1 > scan_elements/in_accel_x_en
echo 1 > scan_elements/in_timestamp_en
echo 64 > buffer0/length
echo 1 > buffer0/enable
hexdump /dev/iio:device0
```

There are no triggers and no events: a device captures on its own while its buffer is enabled.

## Generic Sensor API

The `websensor` module is built in. Sensors the page has permission for are found when it loads.

| `name`                 | Browser class               | Channels                | Unit after `scale` |
| ---------------------- | --------------------------- | ----------------------- | ------------------ |
| `accel_3d`             | `Accelerometer`             | `in_accel_[xyz]`        | m/s²               |
| `linear_accel_3d`      | `LinearAccelerationSensor`  | `in_accel_linear_[xyz]` | m/s²               |
| `gravity`              | `GravitySensor`             | `in_gravity_[xyz]`      | m/s²               |
| `gyro_3d`              | `Gyroscope`                 | `in_anglvel_[xyz]`      | rad/s              |
| `magn_3d`              | `Magnetometer`              | `in_magn_[xyz]`         | Gauss              |
| `als`                  | `AmbientLightSensor`        | `in_illuminance`        | lux                |
| `dev_rotation`         | `AbsoluteOrientationSensor` | `in_rot_quaternion`     | x, y, z and w      |
| `relative_orientation` | `RelativeOrientationSensor` | `in_rot_quaternion`     | x, y, z and w      |

To ask for permission, call `request_sensors('accel_3d', 'gyro_3d')`, or write the names to `/sys/bus/platform/devices/websensor/request`.
No names, or an empty line, means every sensor.

A sensor only runs while its buffer is enabled or one of its `raw` attributes was read in the last `websensor.autosuspend` milliseconds.
Reading `raw` starts it and waits for the first reading, for up to 5 seconds. A synchronous call like `fs.readFileSync` can't wait,
so it fails with `ENOTSUP` unless the sensor is already running.
