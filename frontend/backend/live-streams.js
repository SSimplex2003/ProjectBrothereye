// backend/live-streams.js - open video responses per user.
// An MJPEG stream is one long HTTP response: checking permissions when it starts
// is not enough. When an administrator revokes a viewer's camera access, or
// deactivates or removes them, every stream that viewer still has open is cut.

const open = new Map() // user id -> Set of open responses

/** Remember an open stream response until it closes. */
export function trackStream(userId, res) {
  userId = Number(userId) // ids from the database may arrive as strings
  let set = open.get(userId)
  if (!set) open.set(userId, (set = new Set()))
  set.add(res)
  res.on("close", () => {
    set.delete(res)
    if (!set.size && open.get(userId) === set) open.delete(userId)
  })
}

/** Cut every open stream of this user. Returns how many were closed. */
export function endUserStreams(userId) {
  const set = open.get(Number(userId))
  if (!set) return 0
  const n = set.size
  for (const res of [...set]) res.destroy()
  open.delete(Number(userId))
  return n
}
