//! Area-of-interest refresh kernel for `@vast/entities` (`games/vast/libraries/entities/src/interest`).
//!
//! The host mirrors every registered entity into flat arrays (position, interest radius, interest flags, location
//! id) laid out by TypeScript in this module's linear memory, and keeps one "known" bitset per connection AOI. After
//! spawns, despawns and relocations it rebuilds a location-sorted member index ([`rebuild_members`]), which also
//! gathers each member's position, radius and flags into contiguous member-ordered arrays (the position setter keeps
//! those current between rebuilds). Then, for each AOI it refreshes, it makes two calls: [`scan`] streams the members
//! of the AOI's locations, marks every entity the AOI is interested in and lists the interesting ones it does not know
//! yet (spawn candidates), and [`forget`] lists the sector-scoped entities it knows but no longer wants. TypeScript
//! only touches the entities that actually changed.
//!
//! The interest rule is `ConnectionAOI.isInterestedIn` for entities found through the AOI's location chain:
//! globally visible, an unbounded AOI, an entity that ignores anchor distance, or a squared distance within
//! `aoi radius + entity radius`, computed with the same f64 operations in the same order so results are bit-exact
//! with the TypeScript fallback. Owner-scoped entities (owner-private records) are kept out of the member lists and
//! evaluated in TypeScript.
//!
//! The safe functions here are the kernel; the `extern "C"` exports (wasm32 only) wrap them over the caller's
//! [`Layout`]. There is no allocator and no per-call allocation.

#![cfg_attr(target_arch = "wasm32", no_std)]

/// Entity flag: globally visible, so interesting to every AOI that reaches it, and never forgotten by a refresh.
pub const FLAG_GLOBAL: u32 = 1;

/// Entity flag: ignores the anchor distance (logical records such as players and locations).
pub const FLAG_IGNORE_DISTANCE: u32 = 1 << 1;

/// Entity flag: kept out of the location member lists (owner-private records, evaluated by the caller).
pub const FLAG_UNLISTED: u32 = 1 << 2;

/// Flags that make an entity interesting without a distance test.
const SHORTCUT_FLAGS: u32 = FLAG_GLOBAL | FLAG_IGNORE_DISTANCE;

/// Location id of a free slot.
pub const FREE_LOCATION: i32 = -1;

/// The caller's memory map: element counts and the byte offset of every array, written by TypeScript whenever the
/// layout grows. Slot-indexed arrays are `capacity` long; member-ordered arrays are too, holding the listed slots
/// grouped by location.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct Layout {
    /// Slots per array; a multiple of 32.
    pub capacity: u32,
    /// Slots in use: every slot at or above it is free.
    pub slot_count: u32,
    /// Location ids in use (ids are `0..location_count`; 0 is the root, "no location").
    pub location_count: u32,
    /// `u32` words per bitset (`capacity / 32`).
    pub words: u32,
    /// `f64` entity X positions by slot.
    pub px: u32,
    /// `f64` entity Y positions by slot.
    pub py: u32,
    /// `f64` entity Z positions by slot.
    pub pz: u32,
    /// `f64` entity interest radii by slot.
    pub radius: u32,
    /// `u32` entity flags (`FLAG_*`) by slot.
    pub flags: u32,
    /// `i32` entity location ids by slot ([`FREE_LOCATION`] for free slots).
    pub location: u32,
    /// `u32[location_count + 2]`: member range starts per location id, filled by [`rebuild_members`].
    pub starts: u32,
    /// `u32`: listed slots grouped by location id, filled by [`rebuild_members`].
    pub members: u32,
    /// `i32` by slot: the slot's index in `members` (-1 when not listed), filled by [`rebuild_members`].
    pub member_of: u32,
    /// `f64` member X positions, in member order.
    pub member_x: u32,
    /// `f64` member Y positions, in member order.
    pub member_y: u32,
    /// `f64` member Z positions, in member order.
    pub member_z: u32,
    /// `f64` member interest radii, in member order.
    pub member_radius: u32,
    /// `u32` member flags, in member order.
    pub member_flags: u32,
    /// `u32[chain_capacity]`: the location ids one [`scan`] visits, written by the caller.
    pub chain: u32,
    /// Length of the `chain` array.
    pub chain_capacity: u32,
    /// `u32[words]`: the AOI being refreshed's interested set, cleared by the caller before each AOI.
    pub interested: u32,
    /// `u32[capacity]`: the slots a [`scan`] or [`forget`] call reports.
    pub out: u32,
}

/// The mirrored entity arrays, slot-indexed and all the same length.
#[derive(Clone, Copy)]
pub struct Entities<'a> {
    /// X positions.
    pub px: &'a [f64],
    /// Y positions.
    pub py: &'a [f64],
    /// Z positions.
    pub pz: &'a [f64],
    /// Interest radii.
    pub radius: &'a [f64],
    /// `FLAG_*` bits.
    pub flags: &'a [u32],
    /// Location ids ([`FREE_LOCATION`] for free slots).
    pub location: &'a [i32],
}

/// The location-sorted member index and its member-ordered copies, written by [`rebuild_members`].
pub struct Members<'a> {
    /// Member range starts per location id (`location_count + 2` entries).
    pub starts: &'a mut [u32],
    /// Listed slots grouped by location id.
    pub slots: &'a mut [u32],
    /// Each slot's index in `slots` (-1 when not listed).
    pub member_of: &'a mut [i32],
    /// Member X positions.
    pub x: &'a mut [f64],
    /// Member Y positions.
    pub y: &'a mut [f64],
    /// Member Z positions.
    pub z: &'a mut [f64],
    /// Member interest radii.
    pub radius: &'a mut [f64],
    /// Member flags.
    pub flags: &'a mut [u32],
}

/// The member arrays a [`scan`] reads.
#[derive(Clone, Copy)]
pub struct MemberView<'a> {
    /// Member range starts per location id.
    pub starts: &'a [u32],
    /// Listed slots grouped by location id.
    pub slots: &'a [u32],
    /// Member X positions.
    pub x: &'a [f64],
    /// Member Y positions.
    pub y: &'a [f64],
    /// Member Z positions.
    pub z: &'a [f64],
    /// Member interest radii.
    pub radius: &'a [f64],
    /// Member flags.
    pub flags: &'a [u32],
}

/// Group every listed live slot of `entities` by location id: afterwards location `l`'s members are
/// `slots[starts[l]..starts[l + 1]]` in ascending slot order, with their positions, radii and flags gathered into the
/// member-ordered arrays at the same indices. Slots with a negative or out-of-range location, or with
/// [`FLAG_UNLISTED`], are left out (`member_of` -1). Returns the number of listed slots.
pub fn rebuild_members(entities: Entities, members: Members) -> u32 {
    let Members { starts, slots, member_of, x, y, z, radius, flags } = members;
    let location = entities.location;
    let location_count = starts.len().saturating_sub(2);
    let entity_flags = &entities.flags[..location.len()];
    let listed = |slot: usize, l: i32| l >= 0 && (l as usize) < location_count && entity_flags[slot] & FLAG_UNLISTED == 0;
    starts.fill(0);

    // Count into starts[l + 2]: after the prefix sum, starts[l + 1] is location l's first member, so the forward
    // scatter can use it as l's write cursor and leaves it at l's end, which is starts[l + 1] as a range start.
    for (slot, &l) in location.iter().enumerate() {
        if listed(slot, l) {
            starts[l as usize + 2] += 1;
        }
    }

    let mut total = 0;
    for start in starts.iter_mut() {
        total += *start;
        *start = total;
    }

    for (slot, &l) in location.iter().enumerate() {
        if listed(slot, l) {
            let cursor = &mut starts[l as usize + 1];
            slots[*cursor as usize] = slot as u32;
            *cursor += 1;
        }
    }

    member_of.fill(-1);
    for (index, &slot) in slots[..total as usize].iter().enumerate() {
        let slot = slot as usize;
        member_of[slot] = index as i32;
        x[index] = entities.px[slot];
        y[index] = entities.py[slot];
        z[index] = entities.pz[slot];
        radius[index] = entities.radius[slot];
        flags[index] = entities.flags[slot];
    }

    total
}

/// Mark the AOI's interest in the members of each location in `chain` (the root first, then the AOI's location and
/// its ancestors), skipping slots already marked in `interested`; append each newly interesting slot that is not
/// set in `known` to `out`. `anchor` is the AOI's anchor position (the origin without one) and `radius` its
/// interest radius (`<= 0` means unbounded). Returns the number of slots written to `out`.
pub fn scan(members: MemberView, chain: &[u32], known: &[u32], interested: &mut [u32], out: &mut [u32], anchor: [f64; 3], radius: f64) -> u32 {
    let mut written = 0usize;
    for &location in chain {
        let location = location as usize;
        if location + 1 >= members.starts.len() {
            continue;
        }

        let begin = members.starts[location] as usize;
        let end = (members.starts[location + 1] as usize).min(members.slots.len());
        if begin < end {
            written = scan_range(members, begin, end, known, interested, out, written, anchor, radius);
        }
    }

    written as u32
}

/// Whether the member at `index` is interesting: unbounded AOI, a shortcut flag, or within reach. The same f64
/// operations, in the same order, as `ConnectionAOI.isInterestedIn`.
#[inline(always)]
fn member_hit(members: MemberView, index: usize, anchor: [f64; 3], radius: f64) -> bool {
    if radius <= 0.0 || members.flags[index] & SHORTCUT_FLAGS != 0 {
        return true;
    }

    let total = radius + members.radius[index];
    let dx = members.x[index] - anchor[0];
    let dy = members.y[index] - anchor[1];
    let dz = members.z[index] - anchor[2];
    dx * dx + dy * dy + dz * dz <= total * total
}

/// Mark one interesting slot: set its interested bit and report it when not yet marked and unknown. Returns the new
/// `out` length.
#[inline(always)]
fn take(slot: u32, known: &[u32], interested: &mut [u32], out: &mut [u32], mut written: usize) -> usize {
    let slot = slot as usize;
    let word = slot >> 5;
    if word >= interested.len() || word >= known.len() {
        return written;
    }

    let bit = 1u32 << (slot & 31);
    if interested[word] & bit == 0 {
        interested[word] |= bit;
        if known[word] & bit == 0 && written < out.len() {
            out[written] = slot as u32;
            written += 1;
        }
    }

    written
}

/// [`scan`] over members `begin..end`, one member at a time.
#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
#[allow(clippy::too_many_arguments)]
fn scan_range(members: MemberView, begin: usize, end: usize, known: &[u32], interested: &mut [u32], out: &mut [u32], mut written: usize, anchor: [f64; 3], radius: f64) -> usize {
    for index in begin..end {
        if member_hit(members, index, anchor, radius) {
            written = take(members.slots[index], known, interested, out, written);
        }
    }

    written
}

/// [`scan`] over members `begin..end`, testing two members per step with f64x2 SIMD. Lane-wise IEEE operations in
/// the scalar order give identical results; the bitsets are only touched for hits.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[allow(clippy::too_many_arguments)]
fn scan_range(members: MemberView, begin: usize, end: usize, known: &[u32], interested: &mut [u32], out: &mut [u32], mut written: usize, anchor: [f64; 3], radius: f64) -> usize {
    use core::arch::wasm32::{f64x2_add, f64x2_le, f64x2_mul, f64x2_splat, f64x2_sub, i64x2_bitmask, v128, v128_load};

    if radius <= 0.0 {
        for &slot in &members.slots[begin..end] {
            written = take(slot, known, interested, out, written);
        }

        return written;
    }

    let end = end.min(members.x.len()).min(members.y.len()).min(members.z.len()).min(members.radius.len()).min(members.flags.len());
    let (ax, ay, az, reach) = (f64x2_splat(anchor[0]), f64x2_splat(anchor[1]), f64x2_splat(anchor[2]), f64x2_splat(radius));
    let mut index = begin;
    while index + 2 <= end {
        // SAFETY: index + 2 <= end, which is within every member array; v128_load allows unaligned addresses.
        let (x, y, z, radii) = unsafe {
            (
                v128_load(members.x.as_ptr().add(index) as *const v128),
                v128_load(members.y.as_ptr().add(index) as *const v128),
                v128_load(members.z.as_ptr().add(index) as *const v128),
                v128_load(members.radius.as_ptr().add(index) as *const v128),
            )
        };

        let total = f64x2_add(reach, radii);
        let (dx, dy, dz) = (f64x2_sub(x, ax), f64x2_sub(y, ay), f64x2_sub(z, az));
        let distance = f64x2_add(f64x2_add(f64x2_mul(dx, dx), f64x2_mul(dy, dy)), f64x2_mul(dz, dz));
        let mut hits = i64x2_bitmask(f64x2_le(distance, f64x2_mul(total, total)));
        if members.flags[index] & SHORTCUT_FLAGS != 0 {
            hits |= 1;
        }
        if members.flags[index + 1] & SHORTCUT_FLAGS != 0 {
            hits |= 2;
        }

        if hits & 1 != 0 {
            written = take(members.slots[index], known, interested, out, written);
        }
        if hits & 2 != 0 {
            written = take(members.slots[index + 1], known, interested, out, written);
        }

        index += 2;
    }

    if index < end && member_hit(members, index, anchor, radius) {
        written = take(members.slots[index], known, interested, out, written);
    }

    written
}

/// Append to `out` every slot set in `known` but not in `interested`, except globally visible ones (those leave an
/// AOI only by despawning). Returns the number of slots written.
pub fn forget(flags: &[u32], known: &[u32], interested: &[u32], out: &mut [u32]) -> u32 {
    let words = known.len().min(interested.len()).min(flags.len() / 32);
    let mut written = 0usize;
    let mut word = 0;

    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::{v128, v128_andnot, v128_any_true, v128_load};

        // Four words per step: almost every word is clean (known and interested agree), so skip them in bulk.
        while word + 4 <= words {
            // SAFETY: word + 4 <= words, which is within both slices; v128_load allows unaligned addresses.
            let (k, i) = unsafe { (v128_load(known.as_ptr().add(word) as *const v128), v128_load(interested.as_ptr().add(word) as *const v128)) };
            if v128_any_true(v128_andnot(k, i)) {
                for w in word..word + 4 {
                    written = forget_word(flags, w, known[w] & !interested[w], out, written);
                }
            }

            word += 4;
        }
    }

    while word < words {
        written = forget_word(flags, word, known[word] & !interested[word], out, written);
        word += 1;
    }

    written as u32
}

/// Append the non-global slots of one word's `stale` bits to `out` from `written`; returns the new length.
#[inline(always)]
fn forget_word(flags: &[u32], word: usize, mut stale: u32, out: &mut [u32], mut written: usize) -> usize {
    while stale != 0 {
        let slot = word * 32 + stale.trailing_zeros() as usize;
        stale &= stale - 1;
        if flags[slot] & FLAG_GLOBAL == 0 && written < out.len() {
            out[written] = slot as u32;
            written += 1;
        }
    }

    written
}

#[cfg(target_arch = "wasm32")]
mod exports {
    use super::{Entities, Layout, MemberView, Members};
    use core::slice;

    /// A read-only slice of `len` elements at byte offset `offset`.
    ///
    /// SAFETY: the caller's layout keeps every array in bounds, aligned and disjoint.
    unsafe fn view<'a, T>(offset: u32, len: u32) -> &'a [T] {
        unsafe { slice::from_raw_parts(offset as usize as *const T, len as usize) }
    }

    /// A mutable slice of `len` elements at byte offset `offset`. Same contract as [`view`].
    unsafe fn view_mut<'a, T>(offset: u32, len: u32) -> &'a mut [T] {
        unsafe { slice::from_raw_parts_mut(offset as usize as *mut T, len as usize) }
    }

    /// [`super::rebuild_members`] over the layout's first `slot_count` slots. Returns the listed member count.
    ///
    /// # Safety
    /// `layout` must point at a valid [`Layout`] describing in-bounds, disjoint arrays.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn aoi_rebuild_members(layout: *const Layout) -> u32 {
        unsafe {
            let l = &*layout;
            let (n, slots) = (l.capacity, l.slot_count.min(l.capacity));
            let entities = Entities {
                px: view(l.px, slots),
                py: view(l.py, slots),
                pz: view(l.pz, slots),
                radius: view(l.radius, slots),
                flags: view(l.flags, slots),
                location: view(l.location, slots),
            };

            let members = Members {
                starts: view_mut(l.starts, l.location_count + 2),
                slots: view_mut(l.members, n),
                member_of: view_mut(l.member_of, n),
                x: view_mut(l.member_x, n),
                y: view_mut(l.member_y, n),
                z: view_mut(l.member_z, n),
                radius: view_mut(l.member_radius, n),
                flags: view_mut(l.member_flags, n),
            };

            super::rebuild_members(entities, members)
        }
    }

    /// [`super::scan`] over the first `chain_length` ids of the layout's chain, with the AOI's known bitset at byte
    /// offset `known`. Returns the number of spawn candidates written to the layout's `out` array.
    ///
    /// # Safety
    /// `layout` must point at a valid [`Layout`]; `known` must address `words` words outside every other array.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn aoi_scan(layout: *const Layout, chain_length: u32, known: u32, ax: f64, ay: f64, az: f64, radius: f64) -> u32 {
        unsafe {
            let l = &*layout;
            let n = l.capacity;
            let members = MemberView {
                starts: view(l.starts, l.location_count + 2),
                slots: view(l.members, n),
                x: view(l.member_x, n),
                y: view(l.member_y, n),
                z: view(l.member_z, n),
                radius: view(l.member_radius, n),
                flags: view(l.member_flags, n),
            };

            super::scan(members, view(l.chain, chain_length.min(l.chain_capacity)), view(known, l.words), view_mut(l.interested, l.words), view_mut(l.out, n), [ax, ay, az], radius)
        }
    }

    /// [`super::forget`] for the AOI whose known bitset is at byte offset `known`. Returns the number of slots to
    /// forget written to the layout's `out` array.
    ///
    /// # Safety
    /// Same as [`aoi_scan`].
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn aoi_forget(layout: *const Layout, known: u32) -> u32 {
        unsafe {
            let l = &*layout;
            super::forget(view(l.flags, l.capacity), view(known, l.words), view(l.interested, l.words), view_mut(l.out, l.capacity))
        }
    }

    /// Stop on a panic. Unreachable in practice: every index is bounds-checked against the layout's lengths.
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo) -> ! {
        core::arch::wasm32::unreachable()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A small world: slot -> (location, flags, position, radius), plus the member index built over it.
    struct World {
        location: Vec<i32>,
        flags: Vec<u32>,
        px: Vec<f64>,
        py: Vec<f64>,
        pz: Vec<f64>,
        radius: Vec<f64>,
        starts: Vec<u32>,
        slots: Vec<u32>,
        member_of: Vec<i32>,
        mx: Vec<f64>,
        my: Vec<f64>,
        mz: Vec<f64>,
        mradius: Vec<f64>,
        mflags: Vec<u32>,
    }

    impl World {
        /// `capacity` free slots and `locations` location ids.
        fn new(capacity: usize, locations: usize) -> Self {
            Self {
                location: vec![FREE_LOCATION; capacity],
                flags: vec![0; capacity],
                px: vec![0.0; capacity],
                py: vec![0.0; capacity],
                pz: vec![0.0; capacity],
                radius: vec![0.0; capacity],
                starts: vec![0; locations + 2],
                slots: vec![0; capacity],
                member_of: vec![0; capacity],
                mx: vec![0.0; capacity],
                my: vec![0.0; capacity],
                mz: vec![0.0; capacity],
                mradius: vec![0.0; capacity],
                mflags: vec![0; capacity],
            }
        }

        /// Fill `slot`.
        fn put(&mut self, slot: usize, location: i32, flags: u32, position: [f64; 3], radius: f64) {
            self.location[slot] = location;
            self.flags[slot] = flags;
            [self.px[slot], self.py[slot], self.pz[slot]] = position;
            self.radius[slot] = radius;
        }

        /// Rebuild the member index; returns the listed count.
        fn rebuild(&mut self) -> u32 {
            let entities = Entities { px: &self.px, py: &self.py, pz: &self.pz, radius: &self.radius, flags: &self.flags, location: &self.location };
            let members = Members {
                starts: &mut self.starts,
                slots: &mut self.slots,
                member_of: &mut self.member_of,
                x: &mut self.mx,
                y: &mut self.my,
                z: &mut self.mz,
                radius: &mut self.mradius,
                flags: &mut self.mflags,
            };

            rebuild_members(entities, members)
        }

        /// The member arrays.
        fn members(&self) -> MemberView<'_> {
            MemberView { starts: &self.starts, slots: &self.slots, x: &self.mx, y: &self.my, z: &self.mz, radius: &self.mradius, flags: &self.mflags }
        }

        /// The members of location `l`.
        fn location_members(&self, l: usize) -> &[u32] {
            &self.slots[self.starts[l] as usize..self.starts[l + 1] as usize]
        }
    }

    #[test]
    fn rebuild_groups_by_location_in_slot_order_and_gathers() {
        let mut world = World::new(64, 3);
        world.put(0, 2, 0, [1.0, 2.0, 3.0], 4.0);
        world.put(1, 0, 0, [0.0; 3], 0.0);
        world.put(3, 2, 0, [5.0, 6.0, 7.0], 8.0);
        world.put(4, 1, FLAG_UNLISTED, [0.0; 3], 0.0);
        world.put(5, 1, 0, [0.0; 3], 0.0);

        assert_eq!(world.rebuild(), 4);
        assert_eq!(world.location_members(0), &[1]);
        assert_eq!(world.location_members(1), &[5]);
        assert_eq!(world.location_members(2), &[0, 3]);
        assert_eq!(world.member_of[3], 3);
        assert_eq!(world.member_of[4], -1);
        assert_eq!((world.mx[3], world.my[3], world.mz[3], world.mradius[3]), (5.0, 6.0, 7.0, 8.0));
    }

    #[test]
    fn scan_and_forget_follow_the_interest_rules() {
        let mut world = World::new(64, 3);
        world.put(0, 1, 0, [100.0, 0.0, 0.0], 0.0); // near
        world.put(1, 1, 0, [5000.0, 0.0, 0.0], 0.0); // far
        world.put(2, 1, 0, [5000.0, 0.0, 0.0], 4100.0); // far, but its radius reaches
        world.put(3, 1, FLAG_IGNORE_DISTANCE, [1e9, 0.0, 0.0], 0.0); // logical record
        world.put(4, 0, FLAG_GLOBAL, [1e9, 0.0, 0.0], 0.0); // global at the root
        world.put(5, 2, 0, [0.0; 3], 0.0); // another sector
        world.put(6, 1, 0, [1000.0, 0.0, 0.0], 0.0); // exactly on the boundary
        world.rebuild();

        let mut known = vec![0u32; 2];
        known[0] = 1 << 0 | 1 << 1 | 1 << 5; // knows 0 (still wanted), 1 (now too far) and 5 (other sector)
        let mut interested = vec![0u32; 2];
        let mut out = vec![0u32; 64];

        let found = scan(world.members(), &[0, 1], &known, &mut interested, &mut out, [0.0; 3], 1000.0);
        assert_eq!(&out[..found as usize], &[4, 2, 3, 6]);
        assert_eq!(interested[0], 1 << 0 | 1 << 2 | 1 << 3 | 1 << 4 | 1 << 6);

        let lost = forget(&world.flags, &known, &interested, &mut out);
        assert_eq!(&out[..lost as usize], &[1, 5]);
    }

    #[test]
    fn unbounded_aois_take_every_member_and_skip_marked_slots() {
        let mut world = World::new(32, 2);
        world.put(0, 1, 0, [1e12, 0.0, 0.0], 0.0);
        world.put(1, 1, 0, [0.0; 3], 0.0);
        world.rebuild();

        let known = vec![0u32; 1];
        let mut interested = vec![1u32 << 1];
        let mut out = vec![0u32; 32];
        let found = scan(world.members(), &[1], &known, &mut interested, &mut out, [0.0; 3], 0.0);
        assert_eq!(&out[..found as usize], &[0]);
    }

    #[test]
    fn nan_positions_and_radii_are_never_in_range() {
        let mut world = World::new(32, 2);
        world.put(0, 1, 0, [f64::NAN, 0.0, 0.0], 0.0);
        world.put(1, 1, 0, [0.0; 3], f64::NAN);
        world.put(2, 1, 0, [0.0; 3], 0.0);
        world.rebuild();

        let known = vec![0u32; 1];
        let mut interested = vec![0u32; 1];
        let mut out = vec![0u32; 32];
        let found = scan(world.members(), &[1], &known, &mut interested, &mut out, [0.0; 3], 500.0);
        assert_eq!(&out[..found as usize], &[2]);
    }
}
