"""Camera attitude and rectilinear FOV with explicit source conventions."""
import math
import re


def finite(value):
    if isinstance(value, bool):
        return None
    try:
        value = float(value)
    except (ValueError, TypeError):
        return None
    return value if math.isfinite(value) else None


def vector(value, length):
    if isinstance(value, str):
        value = re.split(r"[\s,]+", value.strip(" []()\t\r\n"))
    if not isinstance(value, (list, tuple)) or len(value) != length:
        return None
    values = [finite(component) for component in value]
    return values if all(component is not None for component in values) else None


def oriented_camera(tags, shape, result):
    props, warnings = result["properties"], result["warnings"]
    orientation = finite(tags.get("IFD0:Orientation"))
    rotations = {1: 0, 2: 0, 3: 180, 4: 180, 5: 90, 6: 90, 7: 270, 8: 270}
    if orientation in rotations:
        props["oi:image_rotation"] = rotations[orientation]
        props["studio:image_mirrored"] = orientation in (2, 4, 5, 7)
    elif tags.get("IFD0:Orientation") is not None:
        warnings.append("Invalid EXIF orientation; image rotation was not inferred.")

    source = "XMP-drone-skydio:"
    raw = tags.get(source + "CameraOrientationQuatNED")
    angles = None
    if raw is not None:
        quaternion = vector([raw.get(key) for key in ("X", "Y", "Z", "W")], 4) if isinstance(raw, dict) else vector(raw, 4)
        norm = math.hypot(*quaternion) if quaternion else 0
        if quaternion is None or not 0.99 <= norm <= 1.01:
            warnings.append("Invalid Skydio NED quaternion (expected unit x,y,z,w); attitude was not derived.")
        elif not isinstance(raw, dict):
            props["studio:camera_orientation_quaternion"] = quaternion
            warnings.append("Skydio positional NED quaternion retained for review; component order is not established by the vendor tag documentation, so it does not supply camera angles.")
        else:
            x, y, z, w = [value / norm for value in quaternion]
            # NED aerospace Z-Y-X attitude; pitch is 0 horizontal and -90 down.
            matrix = [[1 - 2 * (y*y + z*z), 2 * (x*y - z*w), 2 * (x*z + y*w)],
                      [2 * (x*y + z*w), 1 - 2 * (x*x + z*z), 2 * (y*z - x*w)],
                      [2 * (x*z - y*w), 2 * (y*z + x*w), 1 - 2 * (x*x + y*y)]]
            pitch = math.degrees(math.asin(max(-1, min(1, -matrix[2][0]))))
            if abs(abs(pitch) - 90) < 1e-6:
                props["oi:camera_pitch"] = pitch
                warnings.append("Skydio NED attitude is at gimbal lock; heading and roll cannot be independently determined.")
            else:
                angles = [math.degrees(math.atan2(matrix[1][0], matrix[0][0])) % 360,
                          pitch, math.degrees(math.atan2(matrix[2][1], matrix[2][2]))]
            props["studio:camera_orientation_source"] = "Skydio CameraOrientationQuatNED; x,y,z,w; Z-Y-X NED degrees"
            props["studio:camera_orientation_quaternion"] = quaternion
    if tags.get(source + "CameraOrientationNED") is not None:
        ned = vector(tags[source + "CameraOrientationNED"], 3)
        if ned is None or not -90 <= ned[1] <= 90 or not -180 <= ned[0] <= 180:
            angles = None
            warnings.append("Invalid Skydio CameraOrientationNED vector; expected roll,pitch,yaw in degrees.")
        else:
            angles = [ned[2] % 360, ned[1], ned[0]]
            props["studio:camera_orientation_source"] = "Skydio CameraOrientationNED; source roll,pitch,yaw NED degrees"
    if angles is not None:
        props.update(dict(zip(("oi:camera_heading", "oi:camera_pitch", "oi:camera_roll"), angles)))
    elif raw is None and tags.get(source + "CameraOrientationNED") is None:
        fields = {"camera_heading": "GimbalYawDegree", "camera_pitch": "GimbalPitchDegree",
                  "camera_roll": "GimbalRollDegree"}
        for field, tag in fields.items():
            key = "XMP-drone-dji:" + tag
            if key not in tags:
                continue
            value = finite(tags[key])
            limit = 90 if field == "camera_pitch" else 360 if field == "camera_heading" else 180
            if value is None or not -limit <= value <= limit:
                warnings.append(f"Invalid DJI {tag}; field omitted.")
                continue
            props["oi:" + field] = value % 360 if field == "camera_heading" else value
            props["studio:camera_orientation_source"] = "DJI gimbal degrees; pitch 0 horizontal, -90 nadir"
    if "oi:camera_heading" not in props and not any(key.startswith("XMP-drone-") and
            ("Orientation" in key or "Gimbal" in key) for key in tags):
        heading = finite(tags.get("GPS:GPSImgDirection"))
        reference = tags.get("GPS:GPSImgDirectionRef")
        if heading is not None and 0 <= heading <= 360 and reference in (None, "T"):
            props["oi:camera_heading"] = heading % 360
            props["studio:camera_orientation_source"] = "EXIF GPSImgDirection; true north" if reference == "T" else "EXIF GPSImgDirection; reference unspecified"
        elif tags.get("GPS:GPSImgDirection") is not None:
            warnings.append("Invalid or magnetic EXIF image direction; true-north camera heading remains unknown.")

    height, width = shape
    horizontal = vertical = None
    for vendor in ("drone-skydio", "drone-dji"):
        key = f"XMP-{vendor}:CalibratedFocalLength"
        if key not in tags:
            continue
        focal = vector(tags[key], 2)
        scalar = finite(tags[key])
        if focal is None and scalar is not None:
            focal = [scalar, scalar]
        if focal is not None and all(value > 0 for value in focal):
            horizontal = math.degrees(2 * math.atan(width / (2 * focal[0])))
            vertical = math.degrees(2 * math.atan(height / (2 * focal[1])))
            props["studio:camera_fov_source"] = f"{vendor} calibrated focal length in pixels; encoded image dimensions; rectilinear model"
            props["studio:camera_focal_length_pixels"] = focal
            warnings.append("Calibrated FOV assumes calibration matches the encoded image resolution; distortion and later cropping/resizing are not corrected.")
        else:
            warnings.append(f"Invalid {vendor} calibrated focal length; FOV was not derived from it.")
        break
    if horizontal is None:
        focal35 = finite(tags.get("ExifIFD:FocalLengthIn35mmFormat"))
        if focal35 is not None and focal35 > 0:
            diagonal_tangent = math.hypot(36, 24) / (2 * focal35)
            horizontal = math.degrees(2 * math.atan(diagonal_tangent * width / math.hypot(width, height)))
            vertical = math.degrees(2 * math.atan(diagonal_tangent * height / math.hypot(width, height)))
            props["studio:camera_fov_source"] = "35mm-equivalent focal length; diagonal-equivalent rectilinear approximation using encoded aspect ratio"
            warnings.append("FOV derived from 35mm-equivalent focal length is approximate; digital cropping, distortion and rounded source values are not corrected.")
        else:
            fov = finite(tags.get("Composite:FOV"))
            if fov is not None and 0 < fov < 180:
                horizontal = fov
                vertical = math.degrees(2 * math.atan(math.tan(math.radians(fov / 2)) * height / width))
                props["studio:camera_fov_source"] = "ExifTool Composite:FOV horizontal angle; vertical angle from encoded aspect ratio"
            elif tags.get("Composite:FOV") is not None:
                warnings.append("Invalid source FOV; field omitted.")
    if horizontal is not None:
        if orientation in (5, 6, 7, 8):
            horizontal, vertical = vertical, horizontal
        props["oi:horizontal_field_of_view"] = horizontal
        props["oi:vertical_field_of_view"] = vertical
        props["studio:camera_fov_axes"] = "EXIF-oriented displayed image" if orientation in rotations else "Encoded image; EXIF orientation unknown"
    if "studio:camera_orientation_source" in props:
        result["facts"].append("Camera attitude: " + props["studio:camera_orientation_source"] + "; verify vendor conventions before footprint modelling.")
        result["facts"].append("Camera angles: " + ", ".join(
            f"{field} {props['oi:camera_' + field]:.6g} deg" for field in ("heading", "pitch", "roll")
            if "oi:camera_" + field in props) + ".")
    if "studio:camera_fov_source" in props:
        result["facts"].append("Camera FOV: " + props["studio:camera_fov_source"] + ".")
        result["facts"].append(f"FOV: horizontal {horizontal:.6g} deg, vertical {vertical:.6g} deg ({props['studio:camera_fov_axes']}).")
