import re
import sqlite3

# Field numbers of the protobuf messages Antigravity stores in its conversation
# databases. The schema is not published; they were matched against real data
# (thinking + reply tokens equal the output count in every record).
GEN_CHAT_MODEL = 1
CHAT_USAGE = 4
CHAT_MODEL_NAME = 19
USAGE_MODEL_ID = 1
USAGE_INPUT = 2
USAGE_OUTPUT = 3
USAGE_CACHE_WRITE = 4
USAGE_CACHE_READ = 5
USAGE_RESPONSE_ID = 11
STEP_CREATED_AT = 1
STEP_USAGE = 9
STEP_POSITION = 20
POSITION_GENERATION = 3
TIMESTAMP_SECONDS = 1

WIRE_VARINT, WIRE_FIXED64, WIRE_BYTES, WIRE_FIXED32 = 0, 1, 2, 5

EFFORT_SUFFIX_RE = re.compile(r"(-tiered)?-(minimal|low|medium|high|xhigh|max)$")


def read_varint(data, position):
    value = shift = 0
    while True:
        byte = data[position]
        position += 1
        value |= (byte & 0x7F) << shift
        if byte < 0x80:
            return value, position
        shift += 7


def fields(data):
    """First value of every field in a protobuf message: {number: int | bytes}."""
    found = {}
    position = 0
    while position < len(data):
        tag, position = read_varint(data, position)
        number, wire = tag >> 3, tag & 7
        if wire == WIRE_VARINT:
            value, position = read_varint(data, position)
        else:
            if wire == WIRE_BYTES:
                size, position = read_varint(data, position)
            elif wire in (WIRE_FIXED64, WIRE_FIXED32):
                size = 8 if wire == WIRE_FIXED64 else 4
            else:
                raise ValueError(f"unsupported wire type {wire}")
            value = data[position:position + size]
            if len(value) < size:
                raise ValueError("truncated message")
            position += size
        found.setdefault(number, value)
    return found


def message(parent, number):
    value = parent.get(number)
    return fields(value) if isinstance(value, bytes) else {}


def count(usage, number):
    value = usage.get(number, 0)
    return value if isinstance(value, int) else 0


def open_readonly(path):
    # A plain read-only open of a WAL database leaves -wal and -shm files behind.
    # Without pending WAL content the file can be read as immutable instead.
    wal = path.with_name(path.name + "-wal")
    pending = wal.exists() and wal.stat().st_size > 0
    return sqlite3.connect(f"{path.as_uri()}?mode=ro{'' if pending else '&immutable=1'}", uri=True)


def generation_times(db):
    """{generation index: epoch seconds of the step that generation produced}."""
    times = {}
    for (metadata,) in db.execute(
        "-- name: StepMetadata :many\n"
        "SELECT metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx"
    ):
        try:
            step = fields(metadata)
            if STEP_USAGE not in step:
                continue
            seconds = message(step, STEP_CREATED_AT).get(TIMESTAMP_SECONDS)
            generation = message(step, STEP_POSITION).get(POSITION_GENERATION, 0)
        except (ValueError, IndexError, TypeError):
            continue
        if isinstance(seconds, int):
            times.setdefault(generation, seconds)
    return times


def usage_records(path, unknown_model):
    """[(key, ts, model, input, cache_write, cache_read, output)] of one conversation."""
    db = open_readonly(path)
    try:
        # One read transaction, so a generation is never seen without its step.
        db.execute("BEGIN")
        times = generation_times(db)
        generations = db.execute(
            "-- name: Generations :many\nSELECT idx, data FROM gen_metadata ORDER BY idx").fetchall()
    finally:
        db.close()

    parsed = []
    model_names = {}
    for index, data in generations:
        try:
            chat = message(fields(data), GEN_CHAT_MODEL)
            usage = message(chat, CHAT_USAGE)
        except (ValueError, IndexError, TypeError):
            continue
        raw_name = chat.get(CHAT_MODEL_NAME)
        name = None
        if isinstance(raw_name, bytes) and raw_name:
            name = EFFORT_SUFFIX_RE.sub("", raw_name.decode("utf-8", "replace"))
            model_names[usage.get(USAGE_MODEL_ID)] = name
        parsed.append((index, usage, name))

    records = []
    for index, usage, name in parsed:
        tokens = [count(usage, number)
                  for number in (USAGE_INPUT, USAGE_CACHE_WRITE, USAGE_CACHE_READ, USAGE_OUTPUT)]
        # A failed request has an empty usage block. A missing time means that the
        # answer is still being written; the next scan picks it up.
        if index not in times or not any(tokens):
            continue
        response = usage.get(USAGE_RESPONSE_ID)
        identity = response.hex() if isinstance(response, bytes) else f"{path.stem}:{index}"
        # Some records carry only the numeric model id.
        model = name or model_names.get(usage.get(USAGE_MODEL_ID), unknown_model)
        records.append((f"g:{identity}", times[index], model, *tokens))
    return records
