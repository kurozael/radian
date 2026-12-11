// SPDX-FileCopyrightText: 2026 Erin Catto
// SPDX-License-Identifier: MIT

// WebAssembly SIMD128 kernel for Box3D, modelled on simd_sse2.h and simd_neon.h. Selected by core.h when compiling for
// wasm with -msimd128 (B3_SIMD_WASM). Only the 4-wide float operations are vectorized; the single-vector b3V32 helpers
// use the portable struct path in simd.h, as on Neon.
//
// Determinism: every operation here is plain WASM SIMD128, which is fully specified (no relaxed-simd, no fused
// multiply-add), so a module produces bit-identical results on every engine and CPU. Min/max use the pseudo-min/max
// instructions with SSE operand order so results match _mm_min_ps/_mm_max_ps, including for signed zeros.

#pragma once

#include "core.h"

#include "box3d/types.h"

#include <wasm_simd128.h>

// wide float holds 4 numbers
typedef v128_t b3FloatW4;

static inline b3FloatW4 b3ZeroW4( void )
{
	return wasm_f32x4_splat( 0.0f );
}

static inline b3FloatW4 b3SplatW4( float scalar )
{
	return wasm_f32x4_splat( scalar );
}

static inline b3FloatW4 b3SetW4( float a, float b, float c, float d )
{
	return wasm_f32x4_make( a, b, c, d );
}

static inline b3FloatW4 b3LoadW4( const float* data )
{
	return wasm_v128_load( data );
}

static inline void b3StoreW4( float* data, b3FloatW4 a )
{
	wasm_v128_store( data, a );
}

static inline b3FloatW4 b3NegW4( b3FloatW4 a )
{
	return wasm_f32x4_neg( a );
}

static inline b3FloatW4 b3AbsW4( b3FloatW4 a )
{
	return wasm_f32x4_abs( a );
}

static inline b3FloatW4 b3AddW4( b3FloatW4 a, b3FloatW4 b )
{
	return wasm_f32x4_add( a, b );
}

static inline b3FloatW4 b3SubW4( b3FloatW4 a, b3FloatW4 b )
{
	return wasm_f32x4_sub( a, b );
}

static inline b3FloatW4 b3MulW4( b3FloatW4 a, b3FloatW4 b )
{
	return wasm_f32x4_mul( a, b );
}

static inline b3FloatW4 b3DivW4( b3FloatW4 a, b3FloatW4 b )
{
	return wasm_f32x4_div( a, b );
}

static inline b3FloatW4 b3SqrtW4( b3FloatW4 a )
{
	return wasm_f32x4_sqrt( a );
}

// a + b * c. Not fused, to match the scalar path.
static inline b3FloatW4 b3MulAddW4( b3FloatW4 a, b3FloatW4 b, b3FloatW4 c )
{
	return wasm_f32x4_add( a, wasm_f32x4_mul( b, c ) );
}

// a < b ? a : b per lane, like _mm_min_ps. pmin(x, y) is y < x ? y : x, so the operands are swapped.
static inline b3FloatW4 b3MinW4( b3FloatW4 a, b3FloatW4 b )
{
	return wasm_f32x4_pmin( b, a );
}

// a > b ? a : b per lane, like _mm_max_ps. pmax(x, y) is x < y ? y : x, so the operands are swapped.
static inline b3FloatW4 b3MaxW4( b3FloatW4 a, b3FloatW4 b )
{
	return wasm_f32x4_pmax( b, a );
}

static inline b3FloatW4 b3AndW4( b3FloatW4 a, b3FloatW4 b )
{
	return wasm_v128_and( a, b );
}

static inline b3FloatW4 b3OrW4( b3FloatW4 a, b3FloatW4 b )
{
	return wasm_v128_or( a, b );
}

// a & ~b
static inline b3FloatW4 b3AndNotW4( b3FloatW4 a, b3FloatW4 b )
{
	return wasm_v128_andnot( a, b );
}

// This is used to optimize selection of contact softness.
static inline b3FloatW4 b3SoftMaskW4( const int* indexA, const int* indexB )
{
	v128_t zero = wasm_i32x4_splat( 0 );
	v128_t a = wasm_i32x4_eq( wasm_v128_load( indexA ), zero );
	v128_t b = wasm_i32x4_eq( wasm_v128_load( indexB ), zero );
	return wasm_v128_or( a, b );
}

static inline b3FloatW4 b3GreaterThanW4( b3FloatW4 a, b3FloatW4 b )
{
	return wasm_f32x4_gt( a, b );
}

static inline b3FloatW4 b3LessThanW4( b3FloatW4 a, b3FloatW4 b )
{
	return wasm_f32x4_lt( a, b );
}

static inline b3FloatW4 b3EqualsW4( b3FloatW4 a, b3FloatW4 b )
{
	return wasm_f32x4_eq( a, b );
}

static inline bool b3AllZeroW4( b3FloatW4 a )
{
	return wasm_i32x4_all_true( wasm_f32x4_eq( a, wasm_f32x4_splat( 0.0f ) ) );
}

static inline bool b3AnyTrueW4( b3FloatW4 mask )
{
	return wasm_i32x4_bitmask( mask ) != 0;
}

static inline int b3MoveMaskW4( b3FloatW4 mask )
{
	return (int)wasm_i32x4_bitmask( mask );
}

// component-wise returns mask ? b : a
static inline b3FloatW4 b3BlendW4( b3FloatW4 a, b3FloatW4 b, b3FloatW4 mask )
{
	return wasm_v128_bitselect( b, a, mask );
}

// Replace the low bitCount mantissa bits of each lane with baseIndex + lane. The value must be
// positive so the embedded index sorts with the value, and ties fall to the lower index.
static inline b3FloatW4 b3EmbedIndexW4( b3FloatW4 value, int baseIndex, int bitCount )
{
	int mask = ( 1 << bitCount ) - 1;
	v128_t index = wasm_i32x4_add( wasm_i32x4_splat( baseIndex ), wasm_i32x4_make( 0, 1, 2, 3 ) );
	v128_t clearLow = wasm_i32x4_splat( ~mask );
	return wasm_v128_or( wasm_v128_and( value, clearLow ), index );
}

// Recovers the index embedded by b3EmbedIndexW4 from the lane holding the minimum.
static inline int b3MinIndexW4( b3FloatW4 a, int bitCount )
{
	a = b3MinW4( a, wasm_i32x4_shuffle( a, a, 1, 0, 3, 2 ) );
	a = b3MinW4( a, wasm_i32x4_shuffle( a, a, 2, 3, 0, 1 ) );
	return wasm_i32x4_extract_lane( a, 0 ) & ( ( 1 << bitCount ) - 1 );
}

typedef struct b3AABBV
{
	v128_t lower;
	v128_t upper;
} b3AABBV;

B3_FORCE_INLINE b3AABBV b3LoadAABBV( const b3AABB* aabb )
{
	const float* base = &aabb->lowerBound.x;

	// Offset to avoid reading off the end (avoid UB).
	// [lz ux uy uz]
	v128_t v1 = wasm_v128_load( base + 2 );
	b3AABBV result;

	// [lx ly lz ux]
	result.lower = wasm_v128_load( base );

	// [ux uy uz uz]
	result.upper = wasm_i32x4_shuffle( v1, v1, 1, 2, 3, 3 );
	return result;
}

B3_FORCE_INLINE bool b3OverlapAABBV( b3AABBV a, b3AABBV b )
{
	v128_t test = wasm_v128_and( wasm_f32x4_le( a.lower, b.upper ), wasm_f32x4_le( b.lower, a.upper ) );
	return ( wasm_i32x4_bitmask( test ) & 0x7 ) == 0x7;
}

B3_FORCE_INLINE bool b3OverlapNode( b3AABBV av, const b3TreeNode* node )
{
	return b3OverlapAABBV( av, b3LoadAABBV( &node->aabb ) );
}

B3_FORCE_INLINE bool b3OverlapV( const b3AABB* a, const b3AABB* b )
{
	return b3OverlapAABBV( b3LoadAABBV( a ), b3LoadAABBV( b ) );
}

B3_FORCE_INLINE b3AABBV b3UnionAABBV( b3AABBV a, b3AABBV b )
{
	b3AABBV result;
	result.lower = b3MinW4( a.lower, b.lower );
	result.upper = b3MaxW4( a.upper, b.upper );
	return result;
}

B3_FORCE_INLINE b3AABBV b3UnionPairV( const b3TreeNode* pair )
{
	return b3UnionAABBV( b3LoadAABBV( &pair[0].aabb ), b3LoadAABBV( &pair[1].aabb ) );
}

// Conditionally store an AABB. Avoids a branch.
B3_FORCE_INLINE void b3StoreAABBV( b3AABB* aabb, b3AABBV value, bool condition )
{
	// [lx ly lz ux]
	v128_t raw0 = wasm_i32x4_shuffle( value.lower, value.upper, 0, 1, 2, 4 );

	// [lz ux uy uz]
	v128_t raw1 = wasm_i32x4_shuffle( value.lower, value.upper, 2, 4, 5, 6 );

	float* base = &aabb->lowerBound.x;
	v128_t mask = wasm_i32x4_splat( condition ? -1 : 0 );
	v128_t old0 = wasm_v128_load( base );
	v128_t old1 = wasm_v128_load( base + 2 );
	wasm_v128_store( base, wasm_v128_bitselect( raw0, old0, mask ) );
	wasm_v128_store( base + 2, wasm_v128_bitselect( raw1, old1, mask ) );
}

B3_FORCE_INLINE void b3TransposeW4( b3FloatW4 r0, b3FloatW4 r1, b3FloatW4 r2, b3FloatW4 r3, b3FloatW4* c0, b3FloatW4* c1,
									b3FloatW4* c2, b3FloatW4* c3 )
{
	b3FloatW4 t0 = wasm_i32x4_shuffle( r0, r2, 0, 4, 1, 5 );
	b3FloatW4 t1 = wasm_i32x4_shuffle( r1, r3, 0, 4, 1, 5 );
	b3FloatW4 t2 = wasm_i32x4_shuffle( r0, r2, 2, 6, 3, 7 );
	b3FloatW4 t3 = wasm_i32x4_shuffle( r1, r3, 2, 6, 3, 7 );
	*c0 = wasm_i32x4_shuffle( t0, t1, 0, 4, 1, 5 );
	*c1 = wasm_i32x4_shuffle( t0, t1, 2, 6, 3, 7 );
	*c2 = wasm_i32x4_shuffle( t2, t3, 0, 4, 1, 5 );
	*c3 = wasm_i32x4_shuffle( t2, t3, 2, 6, 3, 7 );
}
