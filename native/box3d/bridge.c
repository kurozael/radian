// SPDX-FileCopyrightText: 2026 Facepunch Studios
// SPDX-License-Identifier: MIT

// Thin batch API over Box3D for the vastmmo engine (packages/engine/src/physics/box3d). Compiled together with the
// vendored Box3D sources into one standalone wasm32-wasi reactor module with no imports.
//
// Design rules:
// - The JS side never holds Box3D ids. Bodies are addressed by the caller's slot index, shapes by the Box3D shape index
//   plus the caller's process-unique shape id (checked on every access), joints by the Box3D joint index.
// - Everything is in engine units: Box3D runs with 39.37 length units per metre, so lengths are inches, speeds inches per
//   second, masses kilograms. Only density converts (kg/m^3 in, kg/in^3 inside).
// - Per-step data (moved bodies, sensor and contact events) is written into flat arrays owned by the world, in the exact
//   layouts the TS backend's StepOutput exposes, so JS views them without copying.
// - Queries are batched: an array of rays or shapes in, one hit array out, filtered in C.
// - Small results (a transform, a velocity) go through a per-world scratch array the JS side keeps a view of.

#include "body.h"
#include "contact.h"
#include "physics_world.h"
#include "shape.h"

#include "box3d/box3d.h"
#include "box3d/collision.h"
#include "box3d/math_functions.h"

#include <float.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define B3X_EXPORT( name ) __attribute__( ( export_name( #name ) ) )

// Length units per metre: the engine works in inches.
#define B3X_INCHES_PER_METRE 39.3700787f

// kg/m^3 to kg/in^3.
#define B3X_DENSITY_SCALE ( 1.0f / ( 39.3700787f * 39.3700787f * 39.3700787f ) )

// Tag classes the collision rule table can tell apart.
#define B3X_MAX_CLASSES 256

// Class hash bits used for coarse query filtering (bits 0..55); the remaining bits encode the shape kind.
#define B3X_CLASS_BITS 56
#define B3X_ALL_CLASS_BITS ( ( 1ull << B3X_CLASS_BITS ) - 1ull )

// First kind bit: kind = motion (0 static, 1 kinematic, 2 dynamic) + 3 * sensor.
#define B3X_KIND_SHIFT 56

// Vertex budget for hulls built from raw points: imported model hulls carry at most 32 points.
#define B3X_HULL_VERTICES 32

// Planes the character mover keeps per solve.
#define B3X_MAX_MOVER_PLANES 32

// Doubles per query hit: query, shape id, slot, triangle, fraction, point xyz, normal xyz, started solid.
#define B3X_HIT_STRIDE 12

// Doubles per move event: slot, position xyz, rotation xyzw, fell asleep.
#define B3X_MOVE_STRIDE 9

// Doubles per contact begin event: shape a, shape b, point xyz, normal xyz, approach speed, relative speed.
#define B3X_CONTACT_STRIDE 10

// Doubles per ray in a ray batch: origin xyz, translation xyz.
#define B3X_RAY_STRIDE 6

// Doubles per shape in a shape cast or overlap batch, see b3x_cast_shapes.
#define B3X_SHAPE_QUERY_STRIDE 20

// Points used to approximate a cylinder or cone in shape queries (two rings).
#define B3X_CYLINDER_SIDES 12

// Shape types of B3xShapeDef.
enum
{
	B3X_SHAPE_SPHERE = 0,
	B3X_SHAPE_CAPSULE = 1,
	B3X_SHAPE_BOX = 2,
	B3X_SHAPE_HULL = 3,
	B3X_SHAPE_MESH = 4,
	B3X_SHAPE_HEIGHTFIELD = 5,
};

// B3xShapeDef flags.
enum
{
	B3X_SHAPEF_SENSOR = 1,
	B3X_SHAPEF_CONTACT_EVENTS = 2,
	B3X_SHAPEF_IGNORE_TRACES = 4,
};

// B3xShapeInfo flags. The low two bits hold the body motion.
enum
{
	B3X_INFO_MOTION_MASK = 3,
	B3X_INFO_SENSOR = 4,
	B3X_INFO_IGNORE_TRACES = 8,
	B3X_INFO_LIVE = 16,
};

// Body creation flags.
enum
{
	B3X_BODYF_AWAKE = 1,
	B3X_BODYF_BULLET = 2,
	B3X_BODYF_NO_SLEEP = 4,
};

// Body locks (BodyLock in backend.ts).
enum
{
	B3X_LOCK_X = 1,
	B3X_LOCK_Y = 2,
	B3X_LOCK_Z = 4,
	B3X_LOCK_ROLL = 8,
	B3X_LOCK_PITCH = 16,
	B3X_LOCK_YAW = 32,
};

// Collision rule results (CollisionRulesResult in collision-rules.ts).
enum
{
	B3X_RULE_UNSET = 0,
	B3X_RULE_COLLIDE = 1,
	B3X_RULE_TRIGGER = 2,
	B3X_RULE_IGNORE = 3,
};

// Query shape types in a shape batch.
enum
{
	B3X_QUERY_SPHERE = 0,
	B3X_QUERY_BOX = 1,
	B3X_QUERY_CAPSULE = 2,
	B3X_QUERY_CYLINDER = 3,
	B3X_QUERY_BODY = 4,
};

// Joint types of b3x_joint_create.
enum
{
	B3X_JOINT_WELD = 0,
	B3X_JOINT_REVOLUTE = 1,
	B3X_JOINT_SPHERICAL = 2,
	B3X_JOINT_PRISMATIC = 3,
	B3X_JOINT_DISTANCE = 4,
};

// Shape creation settings, filled by JS through a view of b3x_shape_def() before b3x_shape_create/b3x_shape_update.
typedef struct B3xShapeDef
{
	int32_t type;
	int32_t flags;
	int32_t collisionClass;
	int32_t geometry; // b3HullData*, b3MeshData* or b3HeightFieldData* made with the b3x_*_create functions, or 0
	float density;	  // kg/m^3
	float friction;
	float restitution;
	float rollingResistance;
	float tangentVelocity[3];
	float position[3]; // offset in body space
	float rotation[4]; // xyzw, relative to the body
	float radius;
	float halfHeight; // capsule: half the distance between the sphere centres, along local z
	float halfExtents[3];
	float scale[3];	   // hull and mesh scale
	int32_t points;	   // hull points (packed float xyz) when geometry is 0
	int32_t pointCount;
} B3xShapeDef;

// What the bridge knows about each Box3D shape, indexed by shape index. Read inside filter callbacks.
typedef struct B3xShapeInfo
{
	int32_t userId;
	int32_t slot;
	uint16_t generation;
	uint8_t collisionClass;
	uint8_t flags;
} B3xShapeInfo;

// Per-slot body data.
typedef struct B3xBody
{
	b3BodyId id;
	b3JointId lockJoint;
	float mass;			// override in kg, or 0
	float inertiaScale; // multiplier on the computed inertia
	float center[3];	// centre of mass override
	uint8_t type;
	uint8_t locks;
	uint8_t hasCenter;
	uint8_t massDirty;
} B3xBody;

// Header the JS side reads (as int32) after each step or query: pointers, counts and capacities of the output arrays.
typedef struct B3xOutput
{
	int32_t moves, moveCount, moveCapacity;
	int32_t sensorBegin, sensorBeginCount, sensorBeginCapacity;
	int32_t sensorEnd, sensorEndCount, sensorEndCapacity;
	int32_t contactBegin, contactBeginCount, contactBeginCapacity;
	int32_t contactEnd, contactEndCount, contactEndCapacity;
	int32_t hits, hitCount, hitCapacity;
	int32_t awakeBodyCount;
	int32_t scratch;
} B3xOutput;

// Query filter written by JS: followed in memory by ignoreBodyCount body slots then ignoreShapeCount shape ids.
typedef struct B3xFilter
{
	uint32_t classMask[B3X_MAX_CLASSES / 32];
	int32_t motions; // bit 0 static, 1 kinematic, 2 dynamic
	int32_t sensors; // 0 skip sensors, 1 include them, 2 only sensors
	int32_t ignoreBodyCount;
	int32_t ignoreShapeCount;
} B3xFilter;

// One simulation world plus the bridge's tables and output buffers.
typedef struct B3xWorld
{
	b3WorldId id;
	b3World* world;
	b3BodyId ground;

	B3xBody* bodies;
	int bodyCapacity;

	B3xShapeInfo* shapes;
	int shapeCapacity;

	b3JointId* joints;
	int jointCapacity;

	int* massDirty;
	int massDirtyCount;
	int massDirtyCapacity;

	uint8_t rules[B3X_MAX_CLASSES * B3X_MAX_CLASSES];

	double* moves;
	int32_t* sensorBegin;
	int32_t* sensorEnd;
	double* contactBegin;
	int32_t* contactEnd;
	double* hits;
	B3xOutput out;

	b3ShapeId* shapeScratch;
	int shapeScratchCapacity;

	double scratch[64];
} B3xWorld;

// The shape definition block JS fills.
static B3xShapeDef b3x_shapeDef;

// Log ring: Box3D messages accumulate here until JS drains them (no imports needed).
#define B3X_LOG_CAPACITY 8192
static char b3x_logBuffer[B3X_LOG_CAPACITY];
static int b3x_logLength;

static void b3x_appendLog( const char* message, int length )
{
	if ( length <= 0 )
	{
		return;
	}

	int room = B3X_LOG_CAPACITY - 1 - b3x_logLength;
	if ( length > room )
	{
		length = room;
	}

	if ( length <= 0 )
	{
		return;
	}

	memcpy( b3x_logBuffer + b3x_logLength, message, (size_t)length );
	b3x_logLength += length;
	b3x_logBuffer[b3x_logLength] = 0;
}

static void b3x_logFcn( const char* message )
{
	b3x_appendLog( message, (int)strlen( message ) );
	b3x_appendLog( "\n", 1 );
}

static int b3x_assertFcn( const char* condition, const char* fileName, int lineNumber )
{
	char buffer[256];
	int n = snprintf( buffer, sizeof( buffer ), "assertion failed: %s (%s:%d)\n", condition, fileName, lineNumber );
	b3x_appendLog( buffer, n );
	return 0;
}

// Box3D's default log and assert handlers call printf. The build compiles everything with -Dprintf=b3x_printf so those
// calls land here, in the log ring, which keeps WASI's stdio (and its fd_write/fd_seek/fd_close imports) out of the
// module. stdio.h declares b3x_printf under the same macro.
int b3x_printf( const char* format, ... )
{
	char buffer[512];
	va_list args;
	va_start( args, format );
	int n = vsnprintf( buffer, sizeof( buffer ), format, args );
	va_end( args );
	b3x_appendLog( buffer, n < (int)sizeof( buffer ) ? n : (int)sizeof( buffer ) - 1 );
	return n;
}

static void* b3x_grow( void* data, int elementSize, int oldCapacity, int newCapacity )
{
	void* result = realloc( data, (size_t)elementSize * (size_t)newCapacity );
	if ( result != NULL && newCapacity > oldCapacity )
	{
		memset( (char*)result + (size_t)elementSize * (size_t)oldCapacity, 0,
				(size_t)elementSize * (size_t)( newCapacity - oldCapacity ) );
	}
	return result;
}

static int b3x_nextCapacity( int capacity, int needed )
{
	int result = capacity < 16 ? 16 : capacity;
	while ( result < needed )
	{
		result += result >> 1;
	}
	return result;
}

static b3Quat b3x_quat( float x, float y, float z, float w )
{
	b3Quat q = { { x, y, z }, w };
	float length = sqrtf( x * x + y * y + z * z + w * w );
	if ( length > 0.0f && b3AbsFloat( length - 1.0f ) > 1e-6f )
	{
		float inv = 1.0f / length;
		q.v.x *= inv;
		q.v.y *= inv;
		q.v.z *= inv;
		q.s *= inv;
	}
	else if ( length == 0.0f )
	{
		q = b3Quat_identity;
	}
	return q;
}

static B3xBody* b3x_body( B3xWorld* w, int slot )
{
	if ( slot < 0 || slot >= w->bodyCapacity )
	{
		return NULL;
	}

	B3xBody* body = w->bodies + slot;
	return B3_IS_NULL( body->id ) ? NULL : body;
}

static B3xShapeInfo* b3x_info( B3xWorld* w, b3ShapeId id )
{
	int index = id.index1 - 1;
	if ( index < 0 || index >= w->shapeCapacity )
	{
		return NULL;
	}

	B3xShapeInfo* info = w->shapes + index;
	if ( ( info->flags & B3X_INFO_LIVE ) == 0 || info->generation != id.generation )
	{
		return NULL;
	}

	return info;
}

// The shape a JS handle (Box3D shape index plus caller id) refers to, or a null id.
static b3ShapeId b3x_shapeId( B3xWorld* w, int index1, int userId )
{
	int index = index1 - 1;
	if ( index < 0 || index >= w->shapeCapacity )
	{
		return b3_nullShapeId;
	}

	B3xShapeInfo* info = w->shapes + index;
	if ( ( info->flags & B3X_INFO_LIVE ) == 0 || info->userId != userId )
	{
		return b3_nullShapeId;
	}

	return (b3ShapeId){ index1, w->id.index1 - 1, info->generation };
}

static uint64_t b3x_classBit( int collisionClass )
{
	return 1ull << ( collisionClass % B3X_CLASS_BITS );
}

// The Box3D filter of a shape: its class hash bit as category, every class plus its kind bit as mask. Shape pairs then
// always pass Box3D's bit test (the rule table decides in the custom filter), while queries match on class and kind.
static b3Filter b3x_filter( const B3xShapeInfo* info )
{
	b3Filter filter = { 0 };
	filter.categoryBits = b3x_classBit( info->collisionClass );
	filter.maskBits = B3X_ALL_CLASS_BITS;
	if ( ( info->flags & B3X_INFO_IGNORE_TRACES ) == 0 )
	{
		int kind = ( info->flags & B3X_INFO_MOTION_MASK ) + ( ( info->flags & B3X_INFO_SENSOR ) ? 3 : 0 );
		filter.maskBits |= 1ull << ( B3X_KIND_SHIFT + kind );
	}
	filter.groupIndex = 0;
	return filter;
}

// Custom pair filter: the tag class rule table, plus "sensors only see moving, non-sensor shapes".
static bool b3x_customFilter( b3ShapeId shapeIdA, b3ShapeId shapeIdB, void* context )
{
	B3xWorld* w = (B3xWorld*)context;
	B3xShapeInfo* a = b3x_info( w, shapeIdA );
	B3xShapeInfo* b = b3x_info( w, shapeIdB );
	if ( a == NULL || b == NULL )
	{
		return false;
	}

	uint8_t rule = w->rules[a->collisionClass * B3X_MAX_CLASSES + b->collisionClass];
	bool sensorA = ( a->flags & B3X_INFO_SENSOR ) != 0;
	bool sensorB = ( b->flags & B3X_INFO_SENSOR ) != 0;
	if ( sensorA || sensorB )
	{
		if ( sensorA && sensorB )
		{
			return false;
		}

		const B3xShapeInfo* visitor = sensorA ? b : a;
		if ( ( visitor->flags & B3X_INFO_MOTION_MASK ) == b3_staticBody )
		{
			return false;
		}

		return rule != B3X_RULE_IGNORE;
	}

	return rule == B3X_RULE_UNSET || rule == B3X_RULE_COLLIDE;
}

static void b3x_markMassDirty( B3xWorld* w, int slot )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL || body->massDirty )
	{
		return;
	}

	body->massDirty = 1;
	if ( w->massDirtyCount == w->massDirtyCapacity )
	{
		int capacity = b3x_nextCapacity( w->massDirtyCapacity, w->massDirtyCount + 1 );
		w->massDirty = b3x_grow( w->massDirty, sizeof( int ), w->massDirtyCapacity, capacity );
		w->massDirtyCapacity = capacity;
	}
	w->massDirty[w->massDirtyCount++] = slot;
}

// Recompute a body's mass from its shapes, then apply the caller's mass, inertia scale and centre overrides.
static void b3x_applyMass( B3xWorld* w, B3xBody* body )
{
	body->massDirty = 0;
	if ( body->type != b3_dynamicBody )
	{
		b3Body_ApplyMassFromShapes( body->id );
		return;
	}

	b3Body_ApplyMassFromShapes( body->id );
	bool overrideMass = body->mass > 0.0f;
	bool scaleInertia = body->inertiaScale != 1.0f && body->inertiaScale > 0.0f;
	if ( overrideMass == false && scaleInertia == false && body->hasCenter == 0 )
	{
		return;
	}

	b3MassData data = b3Body_GetMassData( body->id );
	float scale = 1.0f;
	if ( overrideMass )
	{
		if ( data.mass > 0.0f )
		{
			scale = body->mass / data.mass;
		}
		else
		{
			// No volume: treat it as a unit sphere of the given mass.
			float i = 0.4f * body->mass;
			data.inertia = (b3Matrix3){ { i, 0.0f, 0.0f }, { 0.0f, i, 0.0f }, { 0.0f, 0.0f, i } };
		}
		data.mass = body->mass;
	}

	if ( scaleInertia )
	{
		scale *= body->inertiaScale;
	}

	data.inertia.cx = b3MulSV( scale, data.inertia.cx );
	data.inertia.cy = b3MulSV( scale, data.inertia.cy );
	data.inertia.cz = b3MulSV( scale, data.inertia.cz );

	if ( body->hasCenter )
	{
		data.center = (b3Vec3){ body->center[0], body->center[1], body->center[2] };
	}

	b3Body_SetMassData( body->id, data );
	(void)w;
}

static void b3x_flushMass( B3xWorld* w )
{
	for ( int i = 0; i < w->massDirtyCount; ++i )
	{
		B3xBody* body = b3x_body( w, w->massDirty[i] );
		if ( body != NULL && body->massDirty )
		{
			b3x_applyMass( w, body );
		}
	}
	w->massDirtyCount = 0;
}

static b3ShapeId* b3x_bodyShapes( B3xWorld* w, b3BodyId bodyId, int* count )
{
	int n = b3Body_GetShapeCount( bodyId );
	if ( n > w->shapeScratchCapacity )
	{
		int capacity = b3x_nextCapacity( w->shapeScratchCapacity, n );
		w->shapeScratch = b3x_grow( w->shapeScratch, sizeof( b3ShapeId ), w->shapeScratchCapacity, capacity );
		w->shapeScratchCapacity = capacity;
	}

	*count = n > 0 ? b3Body_GetShapes( bodyId, w->shapeScratch, n ) : 0;
	return w->shapeScratch;
}

// Refresh the motion bits (and so the query kind) of every shape on a body after its type changed.
static void b3x_refreshShapeKinds( B3xWorld* w, B3xBody* body )
{
	int count;
	b3ShapeId* ids = b3x_bodyShapes( w, body->id, &count );
	for ( int i = 0; i < count; ++i )
	{
		B3xShapeInfo* info = b3x_info( w, ids[i] );
		if ( info == NULL )
		{
			continue;
		}

		info->flags = (uint8_t)( ( info->flags & ~B3X_INFO_MOTION_MASK ) | body->type );
		b3Shape_SetFilter( ids[i], b3x_filter( info ), false );
	}
}

/// Configure the module: inches as length units, logging into the bridge's ring. Call once before creating worlds.
/// Returns the Box3D version as major * 10000 + minor * 100 + revision.
B3X_EXPORT( b3x_init ) int b3x_init( void )
{
	b3SetLengthUnitsPerMeter( B3X_INCHES_PER_METRE );
	b3SetLogFcn( b3x_logFcn );
	b3SetAssertFcn( b3x_assertFcn );
	b3Version version = b3GetVersion();
	return version.major * 10000 + version.minor * 100 + version.revision;
}

/// Override the length units per metre set by b3x_init (inches). Only affects worlds created afterwards; for tests that
/// compare Box3D's behaviour in metres.
B3X_EXPORT( b3x_set_length_units ) void b3x_set_length_units( float unitsPerMetre )
{
	b3SetLengthUnitsPerMeter( unitsPerMetre );
}

/// 1 when built with the WebAssembly SIMD128 kernel, 0 for the scalar path.
B3X_EXPORT( b3x_simd ) int b3x_simd( void )
{
#if defined( B3_SIMD_WASM )
	return 1;
#else
	return 0;
#endif
}

/// 1 when built with BOX3D_DOUBLE_PRECISION.
B3X_EXPORT( b3x_double_precision ) int b3x_double_precision( void )
{
	return b3IsDoublePrecision() ? 1 : 0;
}

/// Bytes Box3D currently has allocated.
B3X_EXPORT( b3x_byte_count ) double b3x_byte_count( void )
{
	return (double)b3GetByteCount();
}

/// Allocate bytes for JS-written inputs (mesh vertices, query batches). 16-byte aligned.
B3X_EXPORT( b3x_alloc ) void* b3x_alloc( int size )
{
	return aligned_alloc( 16, (size_t)( ( size + 15 ) & ~15 ) );
}

/// Free memory from b3x_alloc.
B3X_EXPORT( b3x_free ) void b3x_free( void* memory )
{
	free( memory );
}

/// The log ring's address. Holds b3x_log_length() bytes of UTF-8.
B3X_EXPORT( b3x_log_buffer ) const char* b3x_log_buffer( void )
{
	return b3x_logBuffer;
}

/// Bytes waiting in the log ring.
B3X_EXPORT( b3x_log_length ) int b3x_log_length( void )
{
	return b3x_logLength;
}

/// Empty the log ring after JS has read it.
B3X_EXPORT( b3x_log_clear ) void b3x_log_clear( void )
{
	b3x_logLength = 0;
	b3x_logBuffer[0] = 0;
}

/// The shape definition block JS fills before b3x_shape_create and b3x_shape_update.
B3X_EXPORT( b3x_shape_def ) B3xShapeDef* b3x_shape_def( void )
{
	return &b3x_shapeDef;
}

/// Size of B3xShapeDef, so the JS side can check its layout.
B3X_EXPORT( b3x_shape_def_size ) int b3x_shape_def_size( void )
{
	return (int)sizeof( B3xShapeDef );
}

/// Size of B3xFilter's fixed part; ignore lists follow it.
B3X_EXPORT( b3x_filter_size ) int b3x_filter_size( void )
{
	return (int)sizeof( B3xFilter );
}

/// Create a world. Gravity in inches per second squared.
B3X_EXPORT( b3x_world_create ) B3xWorld* b3x_world_create( float gx, float gy, float gz )
{
	B3xWorld* w = calloc( 1, sizeof( B3xWorld ) );
	if ( w == NULL )
	{
		return NULL;
	}

	b3WorldDef def = b3DefaultWorldDef();
	def.gravity = (b3Vec3){ gx, gy, gz };
	def.workerCount = 1;
	def.enableSleep = true;
	def.enableContinuous = true;

	// Contact events read each manifold's pre-solve normal velocity, which Box3D only computes for hit-event contacts.
	// The threshold keeps actual hit events from being generated.
	def.hitEventThreshold = FLT_MAX;
	def.userData = w;

	w->id = b3CreateWorld( &def );
	if ( B3_IS_NULL( w->id ) )
	{
		free( w );
		return NULL;
	}

	w->world = b3GetWorldFromId( w->id );
	b3World_SetCustomFilterCallback( w->id, b3x_customFilter, w );
	w->out.scratch = (int32_t)(intptr_t)w->scratch;
	return w;
}

/// Destroy a world and everything in it.
B3X_EXPORT( b3x_world_destroy ) void b3x_world_destroy( B3xWorld* w )
{
	if ( w == NULL )
	{
		return;
	}

	b3DestroyWorld( w->id );
	free( w->bodies );
	free( w->shapes );
	free( w->joints );
	free( w->massDirty );
	free( w->moves );
	free( w->sensorBegin );
	free( w->sensorEnd );
	free( w->contactBegin );
	free( w->contactEnd );
	free( w->hits );
	free( w->shapeScratch );
	free( w );
}

/// The world's output header (B3xOutput, read as int32).
B3X_EXPORT( b3x_world_output ) B3xOutput* b3x_world_output( B3xWorld* w )
{
	return &w->out;
}

/// Set gravity, inches per second squared.
B3X_EXPORT( b3x_world_set_gravity ) void b3x_world_set_gravity( B3xWorld* w, float x, float y, float z )
{
	b3World_SetGravity( w->id, (b3Vec3){ x, y, z } );
}

/// Set the collision rule between two tag classes (symmetric).
B3X_EXPORT( b3x_world_set_rule ) void b3x_world_set_rule( B3xWorld* w, int a, int b, int rule )
{
	if ( a < 0 || b < 0 || a >= B3X_MAX_CLASSES || b >= B3X_MAX_CLASSES )
	{
		return;
	}

	w->rules[a * B3X_MAX_CLASSES + b] = (uint8_t)rule;
	w->rules[b * B3X_MAX_CLASSES + a] = (uint8_t)rule;
}

/// Tune the soft contact solver (b3World_SetContactTuning) and the speed cap, inches per second.
B3X_EXPORT( b3x_world_set_tuning ) void b3x_world_set_tuning( B3xWorld* w, float contactHertz, float dampingRatio,
															  float contactSpeed, float maxLinearSpeed )
{
	b3World_SetContactTuning( w->id, contactHertz, dampingRatio, contactSpeed );
	if ( maxLinearSpeed > 0.0f )
	{
		b3World_SetMaximumLinearSpeed( w->id, maxLinearSpeed );
	}
}

/// Enable or disable sleeping and continuous collision.
B3X_EXPORT( b3x_world_enable ) void b3x_world_enable( B3xWorld* w, int sleeping, int continuous )
{
	b3World_EnableSleeping( w->id, sleeping != 0 );
	b3World_EnableContinuous( w->id, continuous != 0 );
}

/// Apply deferred mass updates (shape changes, mass overrides). Steps and mass queries do this themselves.
B3X_EXPORT( b3x_world_commit ) void b3x_world_commit( B3xWorld* w )
{
	b3x_flushMass( w );
}

static void b3x_ensureOutput( void** data, int32_t* capacity, int elementSize, int needed )
{
	if ( needed <= *capacity )
	{
		return;
	}

	int newCapacity = b3x_nextCapacity( *capacity, needed );
	*data = b3x_grow( *data, elementSize, *capacity, newCapacity );
	*capacity = newCapacity;
}

// Caller id of a shape in an event, or -1 when it was destroyed.
static int b3x_eventUser( B3xWorld* w, b3ShapeId id, int* slot )
{
	B3xShapeInfo* info = b3x_info( w, id );
	if ( info == NULL )
	{
		return -1;
	}

	if ( slot != NULL )
	{
		*slot = info->slot;
	}
	return info->userId;
}

static void b3x_collectMoves( B3xWorld* w )
{
	b3BodyEvents events = b3World_GetBodyEvents( w->id );
	B3xOutput* out = &w->out;
	void* data = w->moves;
	b3x_ensureOutput( &data, &out->moveCapacity, sizeof( double ) * B3X_MOVE_STRIDE, events.moveCount );
	w->moves = data;

	int count = 0;
	for ( int i = 0; i < events.moveCount; ++i )
	{
		const b3BodyMoveEvent* e = events.moveEvents + i;
		int slot = (int)(intptr_t)e->userData;
		B3xBody* body = b3x_body( w, slot );
		if ( body == NULL || body->type != b3_dynamicBody )
		{
			continue;
		}

		double* m = w->moves + count * B3X_MOVE_STRIDE;
		m[0] = slot;
		m[1] = e->transform.p.x;
		m[2] = e->transform.p.y;
		m[3] = e->transform.p.z;
		m[4] = e->transform.q.v.x;
		m[5] = e->transform.q.v.y;
		m[6] = e->transform.q.v.z;
		m[7] = e->transform.q.s;
		m[8] = e->fellAsleep ? 1.0 : 0.0;
		count += 1;
	}

	out->moves = (int32_t)(intptr_t)w->moves;
	out->moveCount = count;
}

static void b3x_collectSensors( B3xWorld* w )
{
	b3SensorEvents events = b3World_GetSensorEvents( w->id );
	B3xOutput* out = &w->out;

	void* data = w->sensorBegin;
	b3x_ensureOutput( &data, &out->sensorBeginCapacity, 2 * sizeof( int32_t ), events.beginCount );
	w->sensorBegin = data;

	int count = 0;
	for ( int i = 0; i < events.beginCount; ++i )
	{
		int sensor = b3x_eventUser( w, events.beginEvents[i].sensorShapeId, NULL );
		int visitor = b3x_eventUser( w, events.beginEvents[i].visitorShapeId, NULL );
		if ( sensor < 0 || visitor < 0 )
		{
			continue;
		}

		w->sensorBegin[2 * count + 0] = sensor;
		w->sensorBegin[2 * count + 1] = visitor;
		count += 1;
	}
	out->sensorBegin = (int32_t)(intptr_t)w->sensorBegin;
	out->sensorBeginCount = count;

	data = w->sensorEnd;
	b3x_ensureOutput( &data, &out->sensorEndCapacity, 2 * sizeof( int32_t ), events.endCount );
	w->sensorEnd = data;

	count = 0;
	for ( int i = 0; i < events.endCount; ++i )
	{
		int sensor = b3x_eventUser( w, events.endEvents[i].sensorShapeId, NULL );
		int visitor = b3x_eventUser( w, events.endEvents[i].visitorShapeId, NULL );
		if ( sensor < 0 || visitor < 0 )
		{
			continue;
		}

		w->sensorEnd[2 * count + 0] = sensor;
		w->sensorEnd[2 * count + 1] = visitor;
		count += 1;
	}
	out->sensorEnd = (int32_t)(intptr_t)w->sensorEnd;
	out->sensorEndCount = count;
}

// Fill one contact begin record from the contact's first manifold: mean contact point, normal from A to B, the largest
// pre-solve approach speed and the bodies' relative speed at that point.
static void b3x_contactRecord( B3xWorld* w, b3ContactId contactId, int userA, int userB, double* r )
{
	r[0] = userA;
	r[1] = userB;
	r[2] = r[3] = r[4] = 0.0;
	r[5] = r[6] = r[7] = 0.0;
	r[8] = r[9] = 0.0;

	if ( b3Contact_IsValid( contactId ) == false )
	{
		return;
	}

	b3ContactData data = b3Contact_GetData( contactId );
	const b3Manifold* manifold = NULL;
	for ( int i = 0; i < data.manifoldCount; ++i )
	{
		if ( data.manifolds[i].pointCount > 0 )
		{
			manifold = data.manifolds + i;
			break;
		}
	}

	if ( manifold == NULL )
	{
		return;
	}

	b3BodyId bodyA = b3Shape_GetBody( data.shapeIdA );
	b3BodyId bodyB = b3Shape_GetBody( data.shapeIdB );
	b3Pos centerA = b3Body_GetWorldCenter( bodyA );

	double px = 0.0, py = 0.0, pz = 0.0;
	float approach = 0.0f;
	for ( int i = 0; i < manifold->pointCount; ++i )
	{
		const b3ManifoldPoint* mp = manifold->points + i;
		px += (double)centerA.x + mp->anchorA.x;
		py += (double)centerA.y + mp->anchorA.y;
		pz += (double)centerA.z + mp->anchorA.z;
		if ( -mp->normalVelocity > approach )
		{
			approach = -mp->normalVelocity;
		}
	}

	double inv = 1.0 / manifold->pointCount;
	px *= inv;
	py *= inv;
	pz *= inv;

	b3Pos point = { (float)px, (float)py, (float)pz };
	b3Vec3 va = b3Body_GetWorldPointVelocity( bodyA, point );
	b3Vec3 vb = b3Body_GetWorldPointVelocity( bodyB, point );
	float relative = b3Length( b3Sub( vb, va ) );

	r[2] = px;
	r[3] = py;
	r[4] = pz;
	r[5] = manifold->normal.x;
	r[6] = manifold->normal.y;
	r[7] = manifold->normal.z;
	r[8] = approach;
	r[9] = relative > approach ? relative : approach;
	(void)w;
}

static void b3x_collectContacts( B3xWorld* w )
{
	b3ContactEvents events = b3World_GetContactEvents( w->id );
	B3xOutput* out = &w->out;

	void* data = w->contactBegin;
	b3x_ensureOutput( &data, &out->contactBeginCapacity, sizeof( double ) * B3X_CONTACT_STRIDE, events.beginCount );
	w->contactBegin = data;

	int count = 0;
	for ( int i = 0; i < events.beginCount; ++i )
	{
		const b3ContactBeginTouchEvent* e = events.beginEvents + i;
		int a = b3x_eventUser( w, e->shapeIdA, NULL );
		int b = b3x_eventUser( w, e->shapeIdB, NULL );
		if ( a < 0 || b < 0 )
		{
			continue;
		}

		b3x_contactRecord( w, e->contactId, a, b, w->contactBegin + count * B3X_CONTACT_STRIDE );
		count += 1;
	}
	out->contactBegin = (int32_t)(intptr_t)w->contactBegin;
	out->contactBeginCount = count;

	data = w->contactEnd;
	b3x_ensureOutput( &data, &out->contactEndCapacity, 2 * sizeof( int32_t ), events.endCount );
	w->contactEnd = data;

	count = 0;
	for ( int i = 0; i < events.endCount; ++i )
	{
		int a = b3x_eventUser( w, events.endEvents[i].shapeIdA, NULL );
		int b = b3x_eventUser( w, events.endEvents[i].shapeIdB, NULL );
		if ( a < 0 || b < 0 )
		{
			continue;
		}

		w->contactEnd[2 * count + 0] = a;
		w->contactEnd[2 * count + 1] = b;
		count += 1;
	}
	out->contactEnd = (int32_t)(intptr_t)w->contactEnd;
	out->contactEndCount = count;
}

/// Advance the world by dt seconds with the given solver sub-steps, then fill the move, sensor and contact arrays.
B3X_EXPORT( b3x_world_step ) void b3x_world_step( B3xWorld* w, float dt, int subSteps )
{
	b3x_flushMass( w );
	b3World_Step( w->id, dt, subSteps < 1 ? 1 : subSteps );
	b3x_collectMoves( w );
	b3x_collectSensors( w );
	b3x_collectContacts( w );
	w->out.awakeBodyCount = b3World_GetAwakeBodyCount( w->id );
}

/// Awake body count.
B3X_EXPORT( b3x_world_awake_count ) int b3x_world_awake_count( B3xWorld* w )
{
	return b3World_GetAwakeBodyCount( w->id );
}

/// Create a body for a caller slot. Rotation is a quaternion (xyzw). Returns 1 on success.
B3X_EXPORT( b3x_body_create ) int b3x_body_create( B3xWorld* w, int slot, int type, double px, double py, double pz, float qx,
												   float qy, float qz, float qw, float vx, float vy, float vz, float ax, float ay,
												   float az, float linearDamping, float angularDamping, float gravityScale,
												   float sleepThreshold, int flags )
{
	if ( slot < 0 )
	{
		return 0;
	}

	if ( slot >= w->bodyCapacity )
	{
		int capacity = b3x_nextCapacity( w->bodyCapacity, slot + 1 );
		w->bodies = b3x_grow( w->bodies, sizeof( B3xBody ), w->bodyCapacity, capacity );
		w->bodyCapacity = capacity;
	}

	B3xBody* body = w->bodies + slot;
	if ( B3_IS_NON_NULL( body->id ) )
	{
		return 0;
	}

	b3BodyDef def = b3DefaultBodyDef();
	def.type = (b3BodyType)type;
	def.position = (b3Pos){ px, py, pz };
	def.rotation = b3x_quat( qx, qy, qz, qw );
	def.linearVelocity = (b3Vec3){ vx, vy, vz };
	def.angularVelocity = (b3Vec3){ ax, ay, az };
	def.linearDamping = linearDamping;
	def.angularDamping = angularDamping;
	def.gravityScale = gravityScale;
	if ( sleepThreshold > 0.0f )
	{
		def.sleepThreshold = sleepThreshold;
	}
	def.isAwake = ( flags & B3X_BODYF_AWAKE ) != 0;
	def.isBullet = ( flags & B3X_BODYF_BULLET ) != 0;
	def.enableSleep = ( flags & B3X_BODYF_NO_SLEEP ) == 0;
	def.userData = (void*)(intptr_t)slot;

	*body = (B3xBody){ 0 };
	body->id = b3CreateBody( w->id, &def );
	body->type = (uint8_t)type;
	body->inertiaScale = 1.0f;
	return B3_IS_NON_NULL( body->id ) ? 1 : 0;
}

static void b3x_releaseShapes( B3xWorld* w, b3BodyId bodyId )
{
	int count;
	b3ShapeId* ids = b3x_bodyShapes( w, bodyId, &count );
	for ( int i = 0; i < count; ++i )
	{
		B3xShapeInfo* info = b3x_info( w, ids[i] );
		if ( info != NULL )
		{
			info->flags = 0;
		}
	}
}

/// Destroy a body, its shapes and its lock joint.
B3X_EXPORT( b3x_body_destroy ) void b3x_body_destroy( B3xWorld* w, int slot )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL )
	{
		return;
	}

	if ( B3_IS_NON_NULL( body->lockJoint ) && b3Joint_IsValid( body->lockJoint ) )
	{
		b3DestroyJoint( body->lockJoint, false );
	}

	b3x_releaseShapes( w, body->id );
	b3DestroyBody( body->id );
	*body = (B3xBody){ 0 };
}

/// Change a body's type (0 static, 1 kinematic, 2 dynamic).
B3X_EXPORT( b3x_body_set_type ) void b3x_body_set_type( B3xWorld* w, int slot, int type )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL || body->type == type )
	{
		return;
	}

	b3Body_SetType( body->id, (b3BodyType)type );
	body->type = (uint8_t)type;
	b3x_refreshShapeKinds( w, body );
	b3x_markMassDirty( w, slot );
}

/// Set linear and angular damping.
B3X_EXPORT( b3x_body_set_damping ) void b3x_body_set_damping( B3xWorld* w, int slot, float linear, float angular )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body != NULL )
	{
		b3Body_SetLinearDamping( body->id, linear );
		b3Body_SetAngularDamping( body->id, angular );
	}
}

/// Set the gravity multiplier.
B3X_EXPORT( b3x_body_set_gravity_scale ) void b3x_body_set_gravity_scale( B3xWorld* w, int slot, float scale )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body != NULL )
	{
		b3Body_SetGravityScale( body->id, scale );
	}
}

/// Set the sleep speed threshold in inches per second (<= 0 keeps Box3D's default) and whether the body may sleep.
B3X_EXPORT( b3x_body_set_sleep ) void b3x_body_set_sleep( B3xWorld* w, int slot, float threshold, int enableSleep )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body != NULL )
	{
		if ( threshold > 0.0f )
		{
			b3Body_SetSleepThreshold( body->id, threshold );
		}
		b3Body_EnableSleep( body->id, enableSleep != 0 );
	}
}

/// Enable continuous collision against other moving bodies.
B3X_EXPORT( b3x_body_set_bullet ) void b3x_body_set_bullet( B3xWorld* w, int slot, int bullet )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body != NULL )
	{
		b3Body_SetBullet( body->id, bullet != 0 );
	}
}

/// Set mass overrides: mass in kg (0 computes it from the shapes), inertia multiplier, optional local centre of mass.
B3X_EXPORT( b3x_body_set_mass ) void b3x_body_set_mass( B3xWorld* w, int slot, float mass, float inertiaScale, int hasCenter,
														float cx, float cy, float cz )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL )
	{
		return;
	}

	body->mass = mass > 0.0f ? mass : 0.0f;
	body->inertiaScale = inertiaScale > 0.0f ? inertiaScale : 1.0f;
	body->hasCenter = hasCenter ? 1 : 0;
	body->center[0] = cx;
	body->center[1] = cy;
	body->center[2] = cz;
	b3x_markMassDirty( w, slot );
}

static b3BodyId b3x_ground( B3xWorld* w )
{
	if ( B3_IS_NULL( w->ground ) )
	{
		b3BodyDef def = b3DefaultBodyDef();
		def.userData = (void*)(intptr_t)-1;
		w->ground = b3CreateBody( w->id, &def );
	}
	return w->ground;
}

// (Re)build a body's lock joint from its lock bits at its current transform. All three rotations lock with fixed
// rotation; two locked rotations keep rotation about the free axis only (a motion lock joint); a single locked rotation
// cannot be expressed in Box3D and is ignored. Linear locks use the same joint, anchored where the body is now.
static void b3x_buildLock( B3xWorld* w, B3xBody* body )
{
	if ( B3_IS_NON_NULL( body->lockJoint ) && b3Joint_IsValid( body->lockJoint ) )
	{
		b3DestroyJoint( body->lockJoint, false );
	}
	body->lockJoint = b3_nullJointId;

	int locks = body->locks;
	int angular = locks & ( B3X_LOCK_ROLL | B3X_LOCK_PITCH | B3X_LOCK_YAW );
	bool fixedRotation = angular == ( B3X_LOCK_ROLL | B3X_LOCK_PITCH | B3X_LOCK_YAW );
	b3Body_SetFixedRotation( body->id, fixedRotation );

	bool linearX = ( locks & B3X_LOCK_X ) != 0, linearY = ( locks & B3X_LOCK_Y ) != 0, linearZ = ( locks & B3X_LOCK_Z ) != 0;
	bool twoAngular = fixedRotation == false && angular != 0 && ( angular & ( angular - 1 ) ) != 0;
	if ( linearX == false && linearY == false && linearZ == false && twoAngular == false )
	{
		return;
	}

	// Frame A's z axis is the free rotation axis; the linear locks are permuted into that frame.
	b3Quat frame = b3Quat_identity;
	bool lockX = linearX, lockY = linearY, lockZ = linearZ;
	if ( twoAngular && ( angular & B3X_LOCK_ROLL ) == 0 )
	{
		// Free roll (about world x): frame z = world x, frame x = world y, frame y = world z.
		frame = (b3Quat){ { 0.5f, 0.5f, 0.5f }, 0.5f };
		lockX = linearY;
		lockY = linearZ;
		lockZ = linearX;
	}
	else if ( twoAngular && ( angular & B3X_LOCK_PITCH ) == 0 )
	{
		// Free pitch (about world y): frame z = world y, frame x = world z, frame y = world x.
		frame = (b3Quat){ { -0.5f, -0.5f, -0.5f }, 0.5f };
		lockX = linearZ;
		lockY = linearX;
		lockZ = linearY;
	}

	b3MotionLockJointDef def = b3DefaultMotionLockJointDef();
	def.base.bodyIdA = b3x_ground( w );
	def.base.bodyIdB = body->id;
	b3WorldTransform xf = b3Body_GetTransform( body->id );
	def.base.localFrameA = (b3Transform){ { (float)xf.p.x, (float)xf.p.y, (float)xf.p.z }, frame };
	def.base.localFrameB = (b3Transform){ b3Vec3_zero, b3MulQuat( b3Conjugate( xf.q ), frame ) };
	def.base.collideConnected = true;
	def.lockLinearX = lockX;
	def.lockLinearY = lockY;
	def.lockLinearZ = lockZ;
	def.lockAngularXY = twoAngular;
	body->lockJoint = b3CreateMotionLockJoint( w->id, &def );
}

/// Lock movement along world axes and rotation about them (BodyLock bits); see b3x_buildLock for what Box3D can express.
B3X_EXPORT( b3x_body_set_locks ) void b3x_body_set_locks( B3xWorld* w, int slot, int locks )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL || body->locks == locks )
	{
		return;
	}

	body->locks = (uint8_t)locks;
	b3x_buildLock( w, body );
	if ( body->type != b3_staticBody )
	{
		b3Body_SetAwake( body->id, true );
	}
}

/// Teleport a body, waking it when asked.
B3X_EXPORT( b3x_body_set_transform ) void b3x_body_set_transform( B3xWorld* w, int slot, double px, double py, double pz,
																  float qx, float qy, float qz, float qw, int wake )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL )
	{
		return;
	}

	b3Body_SetTransform( body->id, (b3Pos){ px, py, pz }, b3x_quat( qx, qy, qz, qw ) );
	if ( B3_IS_NON_NULL( body->lockJoint ) )
	{
		// Re-anchor the lock joint where the body was teleported to.
		b3x_buildLock( w, body );
	}

	if ( wake && body->type != b3_staticBody )
	{
		b3Body_SetAwake( body->id, true );
	}
}

/// Drive a kinematic body to a target transform over dt seconds.
B3X_EXPORT( b3x_body_set_target ) void b3x_body_set_target( B3xWorld* w, int slot, double px, double py, double pz, float qx,
															float qy, float qz, float qw, float dt )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL )
	{
		return;
	}

	b3WorldTransform target = { (b3Pos){ px, py, pz }, b3x_quat( qx, qy, qz, qw ) };
	b3Body_SetTargetTransform( body->id, target, dt > 1e-4f ? dt : 1e-4f, true );
}

/// Write the body origin transform to scratch[0..6]: position xyz, rotation xyzw. Returns 0 for an unknown slot.
B3X_EXPORT( b3x_body_get_transform ) int b3x_body_get_transform( B3xWorld* w, int slot )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL )
	{
		return 0;
	}

	b3WorldTransform xf = b3Body_GetTransform( body->id );
	double* s = w->scratch;
	s[0] = xf.p.x;
	s[1] = xf.p.y;
	s[2] = xf.p.z;
	s[3] = xf.q.v.x;
	s[4] = xf.q.v.y;
	s[5] = xf.q.v.z;
	s[6] = xf.q.s;
	return 1;
}

/// Write linear (scratch[0..2]) and angular (scratch[3..5]) velocity.
B3X_EXPORT( b3x_body_get_velocity ) int b3x_body_get_velocity( B3xWorld* w, int slot )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL )
	{
		return 0;
	}

	b3Vec3 v = b3Body_GetLinearVelocity( body->id );
	b3Vec3 a = b3Body_GetAngularVelocity( body->id );
	double* s = w->scratch;
	s[0] = v.x;
	s[1] = v.y;
	s[2] = v.z;
	s[3] = a.x;
	s[4] = a.y;
	s[5] = a.z;
	return 1;
}

/// Set velocities (mask bit 0 linear, bit 1 angular), waking the body when either is non-zero.
B3X_EXPORT( b3x_body_set_velocity ) void b3x_body_set_velocity( B3xWorld* w, int slot, int mask, float lx, float ly, float lz,
																float ax, float ay, float az )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL || body->type == b3_staticBody )
	{
		return;
	}

	bool wake = false;
	if ( mask & 1 )
	{
		b3Body_SetLinearVelocity( body->id, (b3Vec3){ lx, ly, lz } );
		wake = wake || lx != 0.0f || ly != 0.0f || lz != 0.0f;
	}
	if ( mask & 2 )
	{
		b3Body_SetAngularVelocity( body->id, (b3Vec3){ ax, ay, az } );
		wake = wake || ax != 0.0f || ay != 0.0f || az != 0.0f;
	}
	if ( wake )
	{
		b3Body_SetAwake( body->id, true );
	}
}

/// Add a force, at a world point when hasPoint is set.
B3X_EXPORT( b3x_body_apply_force ) void b3x_body_apply_force( B3xWorld* w, int slot, float fx, float fy, float fz, int hasPoint,
															  double px, double py, double pz )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL || body->type != b3_dynamicBody )
	{
		return;
	}

	if ( hasPoint )
	{
		b3Body_ApplyForce( body->id, (b3Vec3){ fx, fy, fz }, (b3Pos){ px, py, pz }, true );
	}
	else
	{
		b3Body_ApplyForceToCenter( body->id, (b3Vec3){ fx, fy, fz }, true );
	}
}

/// Add a torque.
B3X_EXPORT( b3x_body_apply_torque ) void b3x_body_apply_torque( B3xWorld* w, int slot, float x, float y, float z )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body != NULL && body->type == b3_dynamicBody )
	{
		b3Body_ApplyTorque( body->id, (b3Vec3){ x, y, z }, true );
	}
}

/// Add a linear impulse, at a world point when hasPoint is set.
B3X_EXPORT( b3x_body_apply_impulse ) void b3x_body_apply_impulse( B3xWorld* w, int slot, float ix, float iy, float iz,
																  int hasPoint, double px, double py, double pz )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL || body->type != b3_dynamicBody )
	{
		return;
	}

	if ( hasPoint )
	{
		b3Body_ApplyLinearImpulse( body->id, (b3Vec3){ ix, iy, iz }, (b3Pos){ px, py, pz }, true );
	}
	else
	{
		b3Body_ApplyLinearImpulseToCenter( body->id, (b3Vec3){ ix, iy, iz }, true );
	}
}

/// Add an angular impulse.
B3X_EXPORT( b3x_body_apply_angular_impulse ) void b3x_body_apply_angular_impulse( B3xWorld* w, int slot, float x, float y,
																				  float z )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body != NULL && body->type == b3_dynamicBody )
	{
		b3Body_ApplyAngularImpulse( body->id, (b3Vec3){ x, y, z }, true );
	}
}

/// Clear the force and torque accumulated since the last step.
B3X_EXPORT( b3x_body_clear_forces ) void b3x_body_clear_forces( B3xWorld* w, int slot )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL || body->type != b3_dynamicBody )
	{
		return;
	}

	b3Body* internal = b3GetBodyFullId( w->world, body->id );
	if ( internal->setIndex == b3_awakeSet )
	{
		b3BodySim* sim = b3GetBodySim( w->world, internal );
		sim->force = b3Vec3_zero;
		sim->torque = b3Vec3_zero;
	}
}

/// Velocity of a world point on the body, to scratch[0..2].
B3X_EXPORT( b3x_body_point_velocity ) int b3x_body_point_velocity( B3xWorld* w, int slot, double px, double py, double pz )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL )
	{
		return 0;
	}

	b3Vec3 v = b3Body_GetWorldPointVelocity( body->id, (b3Pos){ px, py, pz } );
	w->scratch[0] = v.x;
	w->scratch[1] = v.y;
	w->scratch[2] = v.z;
	return 1;
}

/// Mass (scratch[0]) and local centre of mass (scratch[1..3]).
B3X_EXPORT( b3x_body_mass_data ) int b3x_body_mass_data( B3xWorld* w, int slot )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL )
	{
		return 0;
	}

	if ( body->massDirty )
	{
		b3x_applyMass( w, body );
	}

	b3MassData data = b3Body_GetMassData( body->id );
	w->scratch[0] = data.mass;
	w->scratch[1] = data.center.x;
	w->scratch[2] = data.center.y;
	w->scratch[3] = data.center.z;
	return 1;
}

/// Whether the body is awake.
B3X_EXPORT( b3x_body_is_awake ) int b3x_body_is_awake( B3xWorld* w, int slot )
{
	B3xBody* body = b3x_body( w, slot );
	return body != NULL && b3Body_IsAwake( body->id ) ? 1 : 0;
}

/// Wake or sleep a body (and its island).
B3X_EXPORT( b3x_body_set_awake ) void b3x_body_set_awake( B3xWorld* w, int slot, int awake )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body != NULL && body->type != b3_staticBody )
	{
		b3Body_SetAwake( body->id, awake != 0 );
	}
}

/// World bounds of the body's shapes: mins to scratch[0..2], maxs to scratch[3..5].
B3X_EXPORT( b3x_body_bounds ) int b3x_body_bounds( B3xWorld* w, int slot )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL || b3Body_GetShapeCount( body->id ) == 0 )
	{
		return 0;
	}

	b3AABB box = b3Body_ComputeAABB( body->id );
	double* s = w->scratch;
	s[0] = box.lowerBound.x;
	s[1] = box.lowerBound.y;
	s[2] = box.lowerBound.z;
	s[3] = box.upperBound.x;
	s[4] = box.upperBound.y;
	s[5] = box.upperBound.z;
	return 1;
}

/// Build a hull from packed float xyz points (quickhull, simplified to at most maxVertices, capped at
/// B3_MAX_HULL_VERTICES). Null when degenerate. Hull shapes copy the hull into the world's hull database, so it may be
/// destroyed or reused afterwards.
B3X_EXPORT( b3x_hull_create ) b3HullData* b3x_hull_create( const float* points, int count, int maxVertices )
{
	if ( points == NULL || count < 4 )
	{
		return NULL;
	}

	if ( maxVertices <= 0 || maxVertices > B3_MAX_HULL_VERTICES )
	{
		maxVertices = B3_MAX_HULL_VERTICES;
	}

	return b3CreateHull( (const b3Vec3*)points, count, maxVertices );
}

/// Free a hull from b3x_hull_create.
B3X_EXPORT( b3x_hull_destroy ) void b3x_hull_destroy( b3HullData* hull )
{
	if ( hull != NULL )
	{
		b3DestroyHull( hull );
	}
}

/// Vertex count of a hull, for diagnostics.
B3X_EXPORT( b3x_hull_vertex_count ) int b3x_hull_vertex_count( const b3HullData* hull )
{
	return hull != NULL ? hull->vertexCount : 0;
}

/// Build a triangle mesh BVH from packed float xyz vertices and int32 triangle indices (counter-clockwise unless flags
/// bit 0 is set). Mesh shapes reference it, so it must outlive them.
B3X_EXPORT( b3x_mesh_create ) b3MeshData* b3x_mesh_create( const float* vertices, int vertexCount, const int32_t* indices,
														   int triangleCount, int flags )
{
	if ( vertices == NULL || indices == NULL || vertexCount < 3 || triangleCount < 1 )
	{
		return NULL;
	}

	b3MeshDef def = { 0 };
	def.vertices = (b3Vec3*)vertices;
	def.indices = (int32_t*)indices;
	def.vertexCount = vertexCount;
	def.triangleCount = triangleCount;
	def.clockWiseWinding = ( flags & 1 ) != 0;
	def.identifyEdges = true;
	def.weldVertices = ( flags & 2 ) != 0;
	def.weldTolerance = 0.01f;
	return b3CreateMesh( &def, NULL, 0 );
}

/// Free a mesh from b3x_mesh_create.
B3X_EXPORT( b3x_mesh_destroy ) void b3x_mesh_destroy( b3MeshData* mesh )
{
	if ( mesh != NULL )
	{
		b3DestroyMesh( mesh );
	}
}

/// Build a height field: countX * countZ heights (row-major, x fastest), cell materials (or null), scale. Box3D height
/// fields are y-up in their body's space; rotate the body to lay one out z-up. Height field shapes reference it.
B3X_EXPORT( b3x_heightfield_create ) b3HeightFieldData* b3x_heightfield_create( const float* heights, int countX, int countZ,
																				const uint8_t* materials, float sx, float sy,
																				float sz, float minHeight, float maxHeight )
{
	if ( heights == NULL || countX < 2 || countZ < 2 )
	{
		return NULL;
	}

	b3HeightFieldDef def = { 0 };
	def.heights = (float*)heights;
	def.materialIndices = (uint8_t*)materials;
	def.scale = (b3Vec3){ sx, sy, sz };
	def.countX = countX;
	def.countZ = countZ;
	def.globalMinimumHeight = minHeight;
	def.globalMaximumHeight = maxHeight;
	return b3CreateHeightField( &def );
}

/// Free a height field from b3x_heightfield_create.
B3X_EXPORT( b3x_heightfield_destroy ) void b3x_heightfield_destroy( b3HeightFieldData* heightField )
{
	if ( heightField != NULL )
	{
		b3DestroyHeightField( heightField );
	}
}

static b3Transform b3x_defTransform( const B3xShapeDef* d )
{
	b3Transform xf;
	xf.p = (b3Vec3){ d->position[0], d->position[1], d->position[2] };
	xf.q = b3x_quat( d->rotation[0], d->rotation[1], d->rotation[2], d->rotation[3] );
	return xf;
}

static bool b3x_isIdentity( b3Transform xf )
{
	return xf.p.x == 0.0f && xf.p.y == 0.0f && xf.p.z == 0.0f && xf.q.v.x == 0.0f && xf.q.v.y == 0.0f && xf.q.v.z == 0.0f;
}

static b3SurfaceMaterial b3x_material( const B3xShapeDef* d )
{
	b3SurfaceMaterial material = b3DefaultSurfaceMaterial();
	material.friction = d->friction;
	material.restitution = d->restitution;
	material.rollingResistance = d->rollingResistance;
	material.tangentVelocity = (b3Vec3){ d->tangentVelocity[0], d->tangentVelocity[1], d->tangentVelocity[2] };
	return material;
}

static float b3x_minHalf( float v )
{
	v = b3AbsFloat( v );
	return v < 0.05f ? 0.05f : v;
}

// Box3D counts a visitor as inside a sensor while it is within B3_OVERLAP_SLOP of it. Sensor spheres, capsules and boxes
// are shrunk by that slop so a body resting against a trigger's face (or on the floor under it) is outside, as with
// the other backends. Hull sensors keep their size.
static float b3x_sensorInset( const B3xShapeDef* d )
{
	return ( d->flags & B3X_SHAPEF_SENSOR ) ? B3_OVERLAP_SLOP : 0.0f;
}

// Sphere or capsule radius of a definition, at least 0.05 inches.
static float b3x_radius( const B3xShapeDef* d )
{
	float radius = d->radius - b3x_sensorInset( d );
	return radius > 0.05f ? radius : 0.05f;
}

// Box hull of a definition, placed by xf.
static b3BoxHull b3x_box( const B3xShapeDef* d, b3Transform xf )
{
	float inset = b3x_sensorInset( d );
	return b3MakeTransformedBoxHull( b3x_minHalf( d->halfExtents[0] - inset ), b3x_minHalf( d->halfExtents[1] - inset ),
									 b3x_minHalf( d->halfExtents[2] - inset ), xf );
}

// Create the Box3D shape described by d on a body.
static b3ShapeId b3x_createShape( b3BodyId bodyId, const b3ShapeDef* def, const B3xShapeDef* d )
{
	b3Transform xf = b3x_defTransform( d );
	switch ( d->type )
	{
		case B3X_SHAPE_SPHERE:
		{
			b3Sphere sphere = { xf.p, b3x_radius( d ) };
			return b3CreateSphereShape( bodyId, def, &sphere );
		}

		case B3X_SHAPE_CAPSULE:
		{
			float radius = b3x_radius( d );
			if ( d->halfHeight * 2.0f <= B3_MIN_CAPSULE_LENGTH )
			{
				b3Sphere sphere = { xf.p, radius };
				return b3CreateSphereShape( bodyId, def, &sphere );
			}

			b3Vec3 axis = b3RotateVector( xf.q, (b3Vec3){ 0.0f, 0.0f, d->halfHeight } );
			b3Capsule capsule = { b3Sub( xf.p, axis ), b3Add( xf.p, axis ), radius };
			return b3CreateCapsuleShape( bodyId, def, &capsule );
		}

		case B3X_SHAPE_BOX:
		{
			b3BoxHull box = b3x_box( d, xf );
			return b3CreateHullShape( bodyId, def, &box.base );
		}

		case B3X_SHAPE_HULL:
		{
			const b3HullData* hull = (const b3HullData*)(intptr_t)d->geometry;
			b3HullData* temporary = NULL;
			if ( hull == NULL )
			{
				temporary = b3x_hull_create( (const float*)(intptr_t)d->points, d->pointCount, B3X_HULL_VERTICES );
				hull = temporary;
			}

			if ( hull == NULL )
			{
				return b3_nullShapeId;
			}

			b3Vec3 scale = { d->scale[0], d->scale[1], d->scale[2] };
			bool unitScale = scale.x == 1.0f && scale.y == 1.0f && scale.z == 1.0f;
			b3ShapeId id = unitScale && b3x_isIdentity( xf ) ? b3CreateHullShape( bodyId, def, hull )
															  : b3CreateTransformedHullShape( bodyId, def, hull, xf, scale );
			b3x_hull_destroy( temporary );
			return id;
		}

		case B3X_SHAPE_MESH:
		{
			const b3MeshData* mesh = (const b3MeshData*)(intptr_t)d->geometry;
			if ( mesh == NULL )
			{
				return b3_nullShapeId;
			}
			return b3CreateMeshShape( bodyId, def, mesh, (b3Vec3){ d->scale[0], d->scale[1], d->scale[2] } );
		}

		case B3X_SHAPE_HEIGHTFIELD:
		{
			const b3HeightFieldData* heightField = (const b3HeightFieldData*)(intptr_t)d->geometry;
			if ( heightField == NULL )
			{
				return b3_nullShapeId;
			}
			return b3CreateHeightFieldShape( bodyId, def, heightField );
		}

		default:
			return b3_nullShapeId;
	}
}

static void b3x_fillInfo( B3xShapeInfo* info, const B3xShapeDef* d, int userId, int slot, int motion )
{
	info->userId = userId;
	info->slot = slot;
	info->collisionClass = (uint8_t)( d->collisionClass < 0 ? 0 : d->collisionClass % B3X_MAX_CLASSES );
	info->flags = (uint8_t)( B3X_INFO_LIVE | ( motion & B3X_INFO_MOTION_MASK ) |
							 ( ( d->flags & B3X_SHAPEF_SENSOR ) ? B3X_INFO_SENSOR : 0 ) |
							 ( ( d->flags & B3X_SHAPEF_IGNORE_TRACES ) ? B3X_INFO_IGNORE_TRACES : 0 ) );
}

/// Add the shape in b3x_shape_def() to a body, tagged with the caller's id. Returns the Box3D shape index (the JS handle,
/// used with the caller id), or 0 on failure. The body's mass updates on the next step or commit.
B3X_EXPORT( b3x_shape_create ) int b3x_shape_create( B3xWorld* w, int slot, int userId )
{
	B3xBody* body = b3x_body( w, slot );
	if ( body == NULL )
	{
		return 0;
	}

	const B3xShapeDef* d = &b3x_shapeDef;
	B3xShapeInfo info;
	b3x_fillInfo( &info, d, userId, slot, body->type );

	b3ShapeDef def = b3DefaultShapeDef();
	def.userData = (void*)(intptr_t)userId;
	def.baseMaterial = b3x_material( d );
	def.density = d->density * B3X_DENSITY_SCALE;
	def.filter = b3x_filter( &info );
	def.enableCustomFiltering = true;
	def.isSensor = ( d->flags & B3X_SHAPEF_SENSOR ) != 0;
	def.enableSensorEvents = true;
	def.enableContactEvents = ( d->flags & B3X_SHAPEF_CONTACT_EVENTS ) != 0;
	def.enableHitEvents = def.enableContactEvents;
	def.updateBodyMass = false;

	b3ShapeId id = b3x_createShape( body->id, &def, d );
	if ( B3_IS_NULL( id ) )
	{
		return 0;
	}

	if ( id.index1 > w->shapeCapacity )
	{
		int capacity = b3x_nextCapacity( w->shapeCapacity, id.index1 );
		w->shapes = b3x_grow( w->shapes, sizeof( B3xShapeInfo ), w->shapeCapacity, capacity );
		w->shapeCapacity = capacity;
	}

	info.generation = id.generation;
	w->shapes[id.index1 - 1] = info;
	b3x_markMassDirty( w, slot );
	return id.index1;
}

/// Remove a shape. The body's mass updates on the next step or commit.
B3X_EXPORT( b3x_shape_destroy ) void b3x_shape_destroy( B3xWorld* w, int index1, int userId )
{
	b3ShapeId id = b3x_shapeId( w, index1, userId );
	if ( B3_IS_NULL( id ) )
	{
		return;
	}

	B3xShapeInfo* info = w->shapes + ( index1 - 1 );
	int slot = info->slot;
	info->flags = 0;
	b3DestroyShape( id, false );
	b3x_markMassDirty( w, slot );
}

/// Apply b3x_shape_def() to an existing shape, in place when the type and sensor flag are unchanged (contacts persist),
/// otherwise by recreating it. Returns the shape's (possibly new) index, or 0 on failure.
B3X_EXPORT( b3x_shape_update ) int b3x_shape_update( B3xWorld* w, int index1, int userId )
{
	b3ShapeId id = b3x_shapeId( w, index1, userId );
	if ( B3_IS_NULL( id ) )
	{
		return 0;
	}

	const B3xShapeDef* d = &b3x_shapeDef;
	B3xShapeInfo* info = w->shapes + ( index1 - 1 );
	int slot = info->slot;
	b3ShapeType type = b3Shape_GetType( id );
	bool sensor = ( d->flags & B3X_SHAPEF_SENSOR ) != 0;
	bool wasSensor = ( info->flags & B3X_INFO_SENSOR ) != 0;

	bool sameType = ( d->type == B3X_SHAPE_SPHERE && type == b3_sphereShape ) ||
					( d->type == B3X_SHAPE_CAPSULE && type == b3_capsuleShape ) ||
					( ( d->type == B3X_SHAPE_BOX || d->type == B3X_SHAPE_HULL ) && type == b3_hullShape ) ||
					( d->type == B3X_SHAPE_MESH && type == b3_meshShape );

	// Capsules that degenerate into spheres change type.
	if ( d->type == B3X_SHAPE_CAPSULE && d->halfHeight * 2.0f <= B3_MIN_CAPSULE_LENGTH )
	{
		sameType = false;
	}

	if ( sameType == false || sensor != wasSensor )
	{
		b3x_shape_destroy( w, index1, userId );
		return b3x_shape_create( w, slot, userId );
	}

	b3Transform xf = b3x_defTransform( d );
	switch ( d->type )
	{
		case B3X_SHAPE_SPHERE:
		{
			b3Sphere sphere = { xf.p, b3x_radius( d ) };
			b3Shape_SetSphere( id, &sphere );
			break;
		}

		case B3X_SHAPE_CAPSULE:
		{
			b3Vec3 axis = b3RotateVector( xf.q, (b3Vec3){ 0.0f, 0.0f, d->halfHeight } );
			b3Capsule capsule = { b3Sub( xf.p, axis ), b3Add( xf.p, axis ), b3x_radius( d ) };
			b3Shape_SetCapsule( id, &capsule );
			break;
		}

		case B3X_SHAPE_BOX:
		{
			b3BoxHull box = b3x_box( d, xf );
			b3Shape_SetHull( id, &box.base );
			break;
		}

		case B3X_SHAPE_HULL:
		{
			const b3HullData* hull = (const b3HullData*)(intptr_t)d->geometry;
			b3HullData* temporary = NULL;
			if ( hull == NULL )
			{
				temporary = b3x_hull_create( (const float*)(intptr_t)d->points, d->pointCount, B3X_HULL_VERTICES );
				hull = temporary;
			}

			if ( hull != NULL )
			{
				b3Vec3 scale = { d->scale[0], d->scale[1], d->scale[2] };
				bool unitScale = scale.x == 1.0f && scale.y == 1.0f && scale.z == 1.0f;
				if ( unitScale && b3x_isIdentity( xf ) )
				{
					b3Shape_SetHull( id, hull );
				}
				else
				{
					b3HullData* baked = b3CloneAndTransformHull( hull, xf, scale );
					b3Shape_SetHull( id, baked );
					b3DestroyHull( baked );
				}
			}

			b3x_hull_destroy( temporary );
			break;
		}

		case B3X_SHAPE_MESH:
		{
			const b3MeshData* mesh = (const b3MeshData*)(intptr_t)d->geometry;
			if ( mesh != NULL )
			{
				b3Shape_SetMesh( id, mesh, (b3Vec3){ d->scale[0], d->scale[1], d->scale[2] } );
			}
			break;
		}

		default:
			break;
	}

	b3Shape_SetSurfaceMaterial( id, b3x_material( d ) );
	b3Shape_SetDensity( id, d->density * B3X_DENSITY_SCALE, false );

	bool events = ( d->flags & B3X_SHAPEF_CONTACT_EVENTS ) != 0;
	b3Shape_EnableContactEvents( id, events );
	b3Shape_EnableHitEvents( id, events );

	uint8_t oldClass = info->collisionClass;
	uint8_t oldFlags = info->flags;
	b3x_fillInfo( info, d, userId, slot, oldFlags & B3X_INFO_MOTION_MASK );
	info->generation = id.generation;
	if ( info->collisionClass != oldClass || info->flags != oldFlags )
	{
		// A new class can change which pairs collide, so existing contacts are rebuilt through the filter.
		b3Shape_SetFilter( id, b3x_filter( info ), info->collisionClass != oldClass );
	}

	b3x_markMassDirty( w, slot );
	return index1;
}

// Query context shared by the ray, shape and overlap callbacks.
typedef struct B3xQuery
{
	B3xWorld* w;
	const B3xFilter* filter;
	const int32_t* ignoreBodies;
	const int32_t* ignoreShapes;
	int queryIndex;
	bool all;
	int start;		  // first hit of this query in w->hits
	int best;		  // closest hit so far (closest mode), or -1
	double origin[3]; // query origin, for hit points relative to it
	int skipSlot;	  // body slot excluded from a body sweep
} B3xQuery;

static b3QueryFilter b3x_queryFilter( const B3xFilter* f )
{
	b3QueryFilter q = b3DefaultQueryFilter();
	uint64_t classes = 0;
	for ( int word = 0; word < B3X_MAX_CLASSES / 32; ++word )
	{
		uint32_t bits = f->classMask[word];
		while ( bits != 0 )
		{
			int bit = __builtin_ctz( bits );
			bits &= bits - 1;
			classes |= b3x_classBit( word * 32 + bit );
		}
	}

	uint64_t kinds = 0;
	for ( int motion = 0; motion < 3; ++motion )
	{
		if ( ( f->motions & ( 1 << motion ) ) == 0 )
		{
			continue;
		}

		if ( f->sensors != 2 )
		{
			kinds |= 1ull << ( B3X_KIND_SHIFT + motion );
		}
		if ( f->sensors != 0 )
		{
			kinds |= 1ull << ( B3X_KIND_SHIFT + motion + 3 );
		}
	}

	q.categoryBits = kinds;
	q.maskBits = classes;
	return q;
}

// Exact filter check for a shape the coarse bit filter let through.
static const B3xShapeInfo* b3x_accept( B3xQuery* q, b3ShapeId shapeId )
{
	const B3xShapeInfo* info = b3x_info( q->w, shapeId );
	if ( info == NULL )
	{
		return NULL;
	}

	const B3xFilter* f = q->filter;
	int c = info->collisionClass;
	if ( ( f->classMask[c >> 5] & ( 1u << ( c & 31 ) ) ) == 0 )
	{
		return NULL;
	}

	if ( info->slot == q->skipSlot )
	{
		return NULL;
	}

	for ( int i = 0; i < f->ignoreBodyCount; ++i )
	{
		if ( q->ignoreBodies[i] == info->slot )
		{
			return NULL;
		}
	}

	for ( int i = 0; i < f->ignoreShapeCount; ++i )
	{
		if ( q->ignoreShapes[i] == info->userId )
		{
			return NULL;
		}
	}

	return info;
}

static double* b3x_pushHit( B3xWorld* w )
{
	B3xOutput* out = &w->out;
	void* data = w->hits;
	b3x_ensureOutput( &data, &out->hitCapacity, sizeof( double ) * B3X_HIT_STRIDE, out->hitCount + 1 );
	w->hits = data;
	out->hits = (int32_t)(intptr_t)w->hits;
	double* hit = w->hits + out->hitCount * B3X_HIT_STRIDE;
	out->hitCount += 1;
	return hit;
}

static void b3x_writeHit( double* hit, const B3xQuery* q, const B3xShapeInfo* info, b3Pos point, b3Vec3 normal, float fraction,
						  int triangle )
{
	hit[0] = q->queryIndex;
	hit[1] = info->userId;
	hit[2] = info->slot;
	hit[3] = triangle;
	hit[4] = fraction;
	hit[5] = point.x;
	hit[6] = point.y;
	hit[7] = point.z;
	hit[8] = normal.x;
	hit[9] = normal.y;
	hit[10] = normal.z;
	hit[11] = fraction <= 0.0f ? 1.0 : 0.0;
}

static float b3x_castCallback( b3ShapeId shapeId, b3Pos point, b3Vec3 normal, float fraction, uint64_t userMaterialId,
							   int triangleIndex, int childIndex, void* context )
{
	B3_UNUSED( userMaterialId, childIndex );
	B3xQuery* q = (B3xQuery*)context;
	const B3xShapeInfo* info = b3x_accept( q, shapeId );
	if ( info == NULL )
	{
		return -1.0f;
	}

	B3xWorld* w = q->w;
	if ( q->all )
	{
		b3x_writeHit( b3x_pushHit( w ), q, info, point, normal, fraction, triangleIndex );
		return 1.0f;
	}

	double* hit;
	if ( q->best < 0 )
	{
		q->best = w->out.hitCount;
		hit = b3x_pushHit( w );
	}
	else
	{
		hit = w->hits + q->best * B3X_HIT_STRIDE;
		if ( fraction >= hit[4] )
		{
			return (float)hit[4];
		}
	}

	b3x_writeHit( hit, q, info, point, normal, fraction, triangleIndex );
	return fraction;
}

// Sort one query's hits by fraction (insertion sort: hit lists are short), ties by shape id for determinism.
static void b3x_sortHits( B3xWorld* w, int start )
{
	double* hits = w->hits;
	int end = w->out.hitCount;
	double temp[B3X_HIT_STRIDE];
	for ( int i = start + 1; i < end; ++i )
	{
		memcpy( temp, hits + i * B3X_HIT_STRIDE, sizeof( temp ) );
		int j = i - 1;
		while ( j >= start )
		{
			double* h = hits + j * B3X_HIT_STRIDE;
			if ( h[4] < temp[4] || ( h[4] == temp[4] && h[1] <= temp[1] ) )
			{
				break;
			}
			memcpy( hits + ( j + 1 ) * B3X_HIT_STRIDE, h, sizeof( temp ) );
			j -= 1;
		}
		memcpy( hits + ( j + 1 ) * B3X_HIT_STRIDE, temp, sizeof( temp ) );
	}
}

static void b3x_beginQueries( B3xWorld* w, const B3xFilter* filter, B3xQuery* q, bool all )
{
	w->out.hitCount = 0;
	w->out.hits = (int32_t)(intptr_t)w->hits;
	const int32_t* lists = (const int32_t*)( filter + 1 );
	*q = (B3xQuery){ 0 };
	q->w = w;
	q->filter = filter;
	q->ignoreBodies = lists;
	q->ignoreShapes = lists + filter->ignoreBodyCount;
	q->all = all;
	q->skipSlot = -2;
}

/// Cast a batch of rays (B3X_RAY_STRIDE doubles each: origin xyz, translation xyz) with one filter. Hits go to the
/// output's hit array (B3X_HIT_STRIDE doubles each), grouped by query in order: every hit nearest first when `all` is
/// set, otherwise the closest hit only. Returns the hit count.
B3X_EXPORT( b3x_cast_rays ) int b3x_cast_rays( B3xWorld* w, const double* rays, int count, const B3xFilter* filter, int all )
{
	B3xQuery q;
	b3x_beginQueries( w, filter, &q, all != 0 );
	b3QueryFilter queryFilter = b3x_queryFilter( filter );
	if ( queryFilter.categoryBits == 0 || queryFilter.maskBits == 0 )
	{
		return 0;
	}

	for ( int i = 0; i < count; ++i )
	{
		const double* r = rays + i * B3X_RAY_STRIDE;
		q.queryIndex = i;
		q.start = w->out.hitCount;
		q.best = -1;
		b3Pos origin = { r[0], r[1], r[2] };
		b3Vec3 translation = { (float)r[3], (float)r[4], (float)r[5] };
		b3World_CastRay( w->id, origin, translation, queryFilter, b3x_castCallback, &q );
		if ( q.all )
		{
			b3x_sortHits( w, q.start );
		}
	}

	return w->out.hitCount;
}

// A convex query proxy: up to B3_MAX_SHAPE_CAST_POINTS points relative to the query origin, plus a radius.
typedef struct B3xProxy
{
	b3Vec3 points[B3_MAX_SHAPE_CAST_POINTS];
	int count;
	float radius;
} B3xProxy;

static b3Vec3 b3x_v( const double* d )
{
	return (b3Vec3){ (float)d[0], (float)d[1], (float)d[2] };
}

// Build the proxy for a primitive query shape from a shape batch entry: [3..6] rotation, [10] type, [11] radius,
// [12] top radius, [13..15] a, [16..18] b.
static bool b3x_primitiveProxy( const double* s, B3xProxy* proxy )
{
	b3Quat rotation = b3x_quat( (float)s[3], (float)s[4], (float)s[5], (float)s[6] );
	int type = (int)s[10];
	float radius = (float)s[11];
	float topRadius = (float)s[12];
	b3Vec3 a = b3x_v( s + 13 );
	b3Vec3 b = b3x_v( s + 16 );
	proxy->count = 0;
	proxy->radius = 0.0f;

	switch ( type )
	{
		case B3X_QUERY_SPHERE:
			proxy->points[0] = b3RotateVector( rotation, a );
			proxy->count = 1;
			proxy->radius = radius;
			return true;

		case B3X_QUERY_CAPSULE:
			proxy->points[0] = b3RotateVector( rotation, a );
			proxy->points[1] = b3RotateVector( rotation, b );
			proxy->count = 2;
			proxy->radius = radius;
			return true;

		case B3X_QUERY_BOX:
			for ( int i = 0; i < 8; ++i )
			{
				b3Vec3 corner = { ( i & 1 ) ? b.x : a.x, ( i & 2 ) ? b.y : a.y, ( i & 4 ) ? b.z : a.z };
				proxy->points[i] = b3RotateVector( rotation, corner );
			}
			proxy->count = 8;
			return true;

		case B3X_QUERY_CYLINDER:
		{
			float top = topRadius < 0.0f ? radius : topRadius;
			b3Vec3 mid = b3MulSV( 0.5f, b3Add( a, b ) );
			int n = 0;
			for ( int i = 0; i < B3X_CYLINDER_SIDES; ++i )
			{
				float angle = 2.0f * B3_PI * (float)i / (float)B3X_CYLINDER_SIDES;
				b3CosSin cs = b3ComputeCosSin( angle );
				b3Vec3 bottom = { mid.x + radius * cs.cosine, mid.y + radius * cs.sine, a.z };
				proxy->points[n++] = b3RotateVector( rotation, bottom );
				if ( top > 0.0f || i == 0 )
				{
					b3Vec3 upper = { mid.x + top * cs.cosine, mid.y + top * cs.sine, b.z };
					proxy->points[n++] = b3RotateVector( rotation, upper );
				}
			}
			proxy->count = n;
			return true;
		}

		default:
			return false;
	}
}

// Proxy for one convex shape of a body placed at (origin-relative) xf. Meshes and height fields are skipped.
static bool b3x_shapeProxy( b3ShapeId shapeId, b3Transform xf, B3xProxy* proxy )
{
	proxy->count = 0;
	proxy->radius = 0.0f;
	switch ( b3Shape_GetType( shapeId ) )
	{
		case b3_sphereShape:
		{
			b3Sphere sphere = b3Shape_GetSphere( shapeId );
			proxy->points[0] = b3TransformPoint( xf, sphere.center );
			proxy->count = 1;
			proxy->radius = sphere.radius;
			return true;
		}

		case b3_capsuleShape:
		{
			b3Capsule capsule = b3Shape_GetCapsule( shapeId );
			proxy->points[0] = b3TransformPoint( xf, capsule.center1 );
			proxy->points[1] = b3TransformPoint( xf, capsule.center2 );
			proxy->count = 2;
			proxy->radius = capsule.radius;
			return true;
		}

		case b3_hullShape:
		{
			const b3HullData* hull = b3Shape_GetHull( shapeId );
			const b3Vec3* points = b3GetHullPoints( hull );
			int count = hull->vertexCount < B3_MAX_SHAPE_CAST_POINTS ? hull->vertexCount : B3_MAX_SHAPE_CAST_POINTS;
			for ( int i = 0; i < count; ++i )
			{
				proxy->points[i] = b3TransformPoint( xf, points[i] );
			}
			proxy->count = count;
			return true;
		}

		default:
			return false;
	}
}

static void b3x_castProxy( B3xWorld* w, B3xQuery* q, b3Pos origin, const B3xProxy* proxy, b3Vec3 translation,
						   b3QueryFilter queryFilter )
{
	b3ShapeProxy shapeProxy = { proxy->points, proxy->count, proxy->radius };
	b3World_CastShape( w->id, origin, &shapeProxy, translation, queryFilter, b3x_castCallback, q );
}

/// Sweep a batch of shapes (B3X_SHAPE_QUERY_STRIDE doubles each: origin xyz, rotation xyzw, translation xyz, type,
/// radius, top radius, a xyz, b xyz) with one filter. Type 4 sweeps body slot `radius` placed at origin/rotation. Hits
/// go to the output's hit array like b3x_cast_rays. Returns the hit count.
B3X_EXPORT( b3x_cast_shapes ) int b3x_cast_shapes( B3xWorld* w, const double* shapes, int count, const B3xFilter* filter, int all )
{
	B3xQuery q;
	b3x_beginQueries( w, filter, &q, all != 0 );
	b3QueryFilter queryFilter = b3x_queryFilter( filter );
	if ( queryFilter.categoryBits == 0 || queryFilter.maskBits == 0 )
	{
		return 0;
	}

	B3xProxy proxy;
	for ( int i = 0; i < count; ++i )
	{
		const double* s = shapes + i * B3X_SHAPE_QUERY_STRIDE;
		q.queryIndex = i;
		q.start = w->out.hitCount;
		q.best = -1;
		q.skipSlot = -2;

		b3Pos origin = { s[0], s[1], s[2] };
		b3Vec3 translation = { (float)s[7], (float)s[8], (float)s[9] };
		int type = (int)s[10];
		if ( type == B3X_QUERY_BODY )
		{
			B3xBody* body = b3x_body( w, (int)s[11] );
			if ( body == NULL )
			{
				continue;
			}

			q.skipSlot = (int)s[11];
			b3Transform xf = { b3Vec3_zero, b3x_quat( (float)s[3], (float)s[4], (float)s[5], (float)s[6] ) };
			int shapeCount;
			b3ShapeId* ids = b3x_bodyShapes( w, body->id, &shapeCount );
			for ( int k = 0; k < shapeCount; ++k )
			{
				if ( b3Shape_IsSensor( ids[k] ) == false && b3x_shapeProxy( ids[k], xf, &proxy ) )
				{
					b3x_castProxy( w, &q, origin, &proxy, translation, queryFilter );
				}
			}
		}
		else if ( b3x_primitiveProxy( s, &proxy ) )
		{
			b3x_castProxy( w, &q, origin, &proxy, translation, queryFilter );
		}

		if ( q.all )
		{
			b3x_sortHits( w, q.start );
		}
	}

	return w->out.hitCount;
}

static bool b3x_overlapCallback( b3ShapeId shapeId, void* context )
{
	B3xQuery* q = (B3xQuery*)context;
	const B3xShapeInfo* info = b3x_accept( q, shapeId );
	if ( info == NULL )
	{
		return true;
	}

	B3xWorld* w = q->w;
	int end = w->out.hitCount;
	for ( int i = q->start; i < end; ++i )
	{
		if ( (int)w->hits[i * B3X_HIT_STRIDE + 1] == info->userId )
		{
			return true;
		}
	}

	b3Pos origin = { q->origin[0], q->origin[1], q->origin[2] };
	b3x_writeHit( b3x_pushHit( w ), q, info, origin, b3Vec3_zero, 0.0f, -1 );
	return q->all;
}

/// Find shapes overlapping a batch of shapes (same layout as b3x_cast_shapes; translation ignored). Each overlapping
/// shape is reported once per query with fraction 0 and the query origin as point. `all` = 0 stops at the first.
B3X_EXPORT( b3x_overlap_shapes ) int b3x_overlap_shapes( B3xWorld* w, const double* shapes, int count, const B3xFilter* filter,
														 int all )
{
	B3xQuery q;
	b3x_beginQueries( w, filter, &q, all != 0 );
	b3QueryFilter queryFilter = b3x_queryFilter( filter );
	if ( queryFilter.categoryBits == 0 || queryFilter.maskBits == 0 )
	{
		return 0;
	}

	B3xProxy proxy;
	for ( int i = 0; i < count; ++i )
	{
		const double* s = shapes + i * B3X_SHAPE_QUERY_STRIDE;
		q.queryIndex = i;
		q.start = w->out.hitCount;
		q.skipSlot = -2;
		q.origin[0] = s[0];
		q.origin[1] = s[1];
		q.origin[2] = s[2];

		b3Pos origin = { s[0], s[1], s[2] };
		int type = (int)s[10];
		if ( type == B3X_QUERY_BODY )
		{
			B3xBody* body = b3x_body( w, (int)s[11] );
			if ( body == NULL )
			{
				continue;
			}

			q.skipSlot = (int)s[11];
			b3Transform xf = { b3Vec3_zero, b3x_quat( (float)s[3], (float)s[4], (float)s[5], (float)s[6] ) };
			int shapeCount;
			b3ShapeId* ids = b3x_bodyShapes( w, body->id, &shapeCount );
			for ( int k = 0; k < shapeCount; ++k )
			{
				if ( b3Shape_IsSensor( ids[k] ) == false && b3x_shapeProxy( ids[k], xf, &proxy ) )
				{
					b3ShapeProxy shapeProxy = { proxy.points, proxy.count, proxy.radius };
					b3World_OverlapShape( w->id, origin, &shapeProxy, queryFilter, b3x_overlapCallback, &q );
				}
			}
		}
		else if ( b3x_primitiveProxy( s, &proxy ) )
		{
			b3ShapeProxy shapeProxy = { proxy.points, proxy.count, proxy.radius };
			b3World_OverlapShape( w->id, origin, &shapeProxy, queryFilter, b3x_overlapCallback, &q );
		}
	}

	return w->out.hitCount;
}

/// Find shapes whose bounding boxes overlap a world box (mins xyz, maxs xyz). Reported like b3x_overlap_shapes.
B3X_EXPORT( b3x_overlap_aabb ) int b3x_overlap_aabb( B3xWorld* w, float minX, float minY, float minZ, float maxX, float maxY,
													 float maxZ, const B3xFilter* filter )
{
	B3xQuery q;
	b3x_beginQueries( w, filter, &q, true );
	b3QueryFilter queryFilter = b3x_queryFilter( filter );
	if ( queryFilter.categoryBits == 0 || queryFilter.maskBits == 0 )
	{
		return 0;
	}

	q.origin[0] = 0.5 * ( minX + maxX );
	q.origin[1] = 0.5 * ( minY + maxY );
	q.origin[2] = 0.5 * ( minZ + maxZ );
	b3AABB box = { { minX, minY, minZ }, { maxX, maxY, maxZ } };
	b3World_OverlapAABB( w->id, box, queryFilter, b3x_overlapCallback, &q );
	return w->out.hitCount;
}

// Mover state while gathering planes.
typedef struct B3xMover
{
	B3xQuery query;
	b3CollisionPlane planes[B3X_MAX_MOVER_PLANES];
	b3Vec3 points[B3X_MAX_MOVER_PLANES];
	int users[B3X_MAX_MOVER_PLANES];
	int planeCount;
} B3xMover;

static bool b3x_moverPlanes( b3ShapeId shapeId, const b3PlaneResult* planes, int planeCount, void* context )
{
	B3xMover* m = (B3xMover*)context;
	const B3xShapeInfo* info = b3x_accept( &m->query, shapeId );
	if ( info == NULL )
	{
		return true;
	}

	for ( int i = 0; i < planeCount && m->planeCount < B3X_MAX_MOVER_PLANES; ++i )
	{
		m->planes[m->planeCount] = (b3CollisionPlane){ planes[i].plane, FLT_MAX, 0.0f, true };
		m->points[m->planeCount] = planes[i].point;
		m->users[m->planeCount] = info->userId;
		m->planeCount += 1;
	}
	return true;
}

static bool b3x_moverFilter( b3ShapeId shapeId, void* context )
{
	B3xMover* m = (B3xMover*)context;
	return b3x_accept( &m->query, shapeId ) != NULL;
}

/// Move a capsule character through the world (Box3D's plane solver mover). io, in doubles: [0..2] position (in/out),
/// [3..5] velocity (in/out, clipped against the touching planes), [6] dt, [7..9] capsule centre 1 and [10..12] centre 2
/// relative to the position, [13] radius, [14] max iterations, [15] stop tolerance. Afterwards [16] holds the plane count
/// and planes follow from [20], 8 doubles each: normal xyz, offset, point xyz (world), shape id. Returns the plane count.
B3X_EXPORT( b3x_mover_move ) int b3x_mover_move( B3xWorld* w, double* io, const B3xFilter* filter )
{
	B3xMover m;
	b3x_beginQueries( w, filter, &m.query, true );
	m.planeCount = 0;
	b3QueryFilter queryFilter = b3x_queryFilter( filter );

	b3Pos position = { io[0], io[1], io[2] };
	b3Vec3 velocity = { (float)io[3], (float)io[4], (float)io[5] };
	float dt = (float)io[6];
	b3Capsule capsule = { b3x_v( io + 7 ), b3x_v( io + 10 ), (float)io[13] };
	int iterations = io[14] > 0.0 ? (int)io[14] : 5;
	float tolerance = io[15] > 0.0 ? (float)io[15] : 0.01f * B3X_INCHES_PER_METRE;

	b3Pos target = { position.x + dt * velocity.x, position.y + dt * velocity.y, position.z + dt * velocity.z };
	for ( int iteration = 0; iteration < iterations; ++iteration )
	{
		m.planeCount = 0;
		b3World_CollideMover( w->id, position, &capsule, queryFilter, b3x_moverPlanes, &m );

		b3Vec3 targetDelta = { (float)( target.x - position.x ), (float)( target.y - position.y ),
							   (float)( target.z - position.z ) };
		b3PlaneSolverResult result = b3SolvePlanes( targetDelta, m.planes, m.planeCount );
		float fraction = b3World_CastMover( w->id, position, &capsule, result.delta, queryFilter, b3x_moverFilter, &m );

		b3Vec3 delta = b3MulSV( fraction, result.delta );
		position.x += delta.x;
		position.y += delta.y;
		position.z += delta.z;
		if ( b3LengthSquared( delta ) < tolerance * tolerance )
		{
			break;
		}
	}

	velocity = b3ClipVector( velocity, m.planes, m.planeCount );

	io[0] = position.x;
	io[1] = position.y;
	io[2] = position.z;
	io[3] = velocity.x;
	io[4] = velocity.y;
	io[5] = velocity.z;
	io[16] = m.planeCount;
	for ( int i = 0; i < m.planeCount; ++i )
	{
		double* p = io + 20 + 8 * i;
		p[0] = m.planes[i].plane.normal.x;
		p[1] = m.planes[i].plane.normal.y;
		p[2] = m.planes[i].plane.normal.z;
		p[3] = m.planes[i].plane.offset;
		p[4] = position.x + m.points[i].x;
		p[5] = position.y + m.points[i].y;
		p[6] = position.z + m.points[i].z;
		p[7] = m.users[i];
	}
	return m.planeCount;
}

/// Gather the collision planes around a capsule at io[0..2] (layout as b3x_mover_move) without moving it.
B3X_EXPORT( b3x_mover_collide ) int b3x_mover_collide( B3xWorld* w, double* io, const B3xFilter* filter )
{
	B3xMover m;
	b3x_beginQueries( w, filter, &m.query, true );
	m.planeCount = 0;
	b3Pos position = { io[0], io[1], io[2] };
	b3Capsule capsule = { b3x_v( io + 7 ), b3x_v( io + 10 ), (float)io[13] };
	b3World_CollideMover( w->id, position, &capsule, b3x_queryFilter( filter ), b3x_moverPlanes, &m );
	io[16] = m.planeCount;
	for ( int i = 0; i < m.planeCount; ++i )
	{
		double* p = io + 20 + 8 * i;
		p[0] = m.planes[i].plane.normal.x;
		p[1] = m.planes[i].plane.normal.y;
		p[2] = m.planes[i].plane.normal.z;
		p[3] = m.planes[i].plane.offset;
		p[4] = position.x + m.points[i].x;
		p[5] = position.y + m.points[i].y;
		p[6] = position.z + m.points[i].z;
		p[7] = m.users[i];
	}
	return m.planeCount;
}

/// Sweep a capsule mover (layout as b3x_mover_move) by translation [3..5] (not scaled by dt). Returns the fraction
/// travelled before touching something.
B3X_EXPORT( b3x_mover_cast ) float b3x_mover_cast( B3xWorld* w, const double* io, const B3xFilter* filter )
{
	B3xMover m;
	b3x_beginQueries( w, filter, &m.query, true );
	b3Pos position = { io[0], io[1], io[2] };
	b3Capsule capsule = { b3x_v( io + 7 ), b3x_v( io + 10 ), (float)io[13] };
	b3Vec3 translation = { (float)io[3], (float)io[4], (float)io[5] };
	return b3World_CastMover( w->id, position, &capsule, translation, b3x_queryFilter( filter ), b3x_moverFilter, &m );
}

// Copy the caller's bodies, frames and collide flag into a typed joint definition, keeping the type's defaults for
// everything else (constraint stiffness, thresholds, the validation cookie).
static void b3x_jointBase( b3JointDef* target, const b3JointDef* source )
{
	target->bodyIdA = source->bodyIdA;
	target->bodyIdB = source->bodyIdB;
	target->localFrameA = source->localFrameA;
	target->localFrameB = source->localFrameB;
	target->collideConnected = source->collideConnected;
}

/// Create a joint between two body slots (-1 is the world). params, in doubles: [0..2] frame A position and [3..6]
/// rotation in body A space, [7..9] and [10..13] frame B, [14] collide connected, [15] enable spring, [16] hertz,
/// [17] damping ratio, [18] enable limit, [19] lower, [20] upper, [21] enable motor, [22] max motor force or torque,
/// [23] motor speed, [24] distance length, [25] weld linear hertz, [26] weld angular hertz, [27] enable cone limit,
/// [28] cone angle. Returns the joint index (the JS handle), or 0.
B3X_EXPORT( b3x_joint_create ) int b3x_joint_create( B3xWorld* w, int type, int slotA, int slotB, const double* p )
{
	b3BodyId bodyA = slotA < 0 ? b3x_ground( w ) : ( b3x_body( w, slotA ) ? b3x_body( w, slotA )->id : b3_nullBodyId );
	b3BodyId bodyB = slotB < 0 ? b3x_ground( w ) : ( b3x_body( w, slotB ) ? b3x_body( w, slotB )->id : b3_nullBodyId );
	if ( B3_IS_NULL( bodyA ) || B3_IS_NULL( bodyB ) )
	{
		return 0;
	}

	b3JointDef base = { 0 };
	base.bodyIdA = bodyA;
	base.bodyIdB = bodyB;
	base.localFrameA = (b3Transform){ b3x_v( p ), b3x_quat( (float)p[3], (float)p[4], (float)p[5], (float)p[6] ) };
	base.localFrameB = (b3Transform){ b3x_v( p + 7 ), b3x_quat( (float)p[10], (float)p[11], (float)p[12], (float)p[13] ) };
	base.collideConnected = p[14] != 0.0;

	b3JointId id = b3_nullJointId;
	switch ( type )
	{
		case B3X_JOINT_WELD:
		{
			b3WeldJointDef def = b3DefaultWeldJointDef();
			b3x_jointBase( &def.base, &base );
			def.linearHertz = (float)p[25];
			def.angularHertz = (float)p[26];
			def.linearDampingRatio = (float)p[17];
			def.angularDampingRatio = (float)p[17];
			id = b3CreateWeldJoint( w->id, &def );
			break;
		}

		case B3X_JOINT_REVOLUTE:
		{
			b3RevoluteJointDef def = b3DefaultRevoluteJointDef();
			b3x_jointBase( &def.base, &base );
			def.enableSpring = p[15] != 0.0;
			def.hertz = (float)p[16];
			def.dampingRatio = (float)p[17];
			def.enableLimit = p[18] != 0.0;
			def.lowerAngle = (float)p[19];
			def.upperAngle = (float)p[20];
			def.enableMotor = p[21] != 0.0;
			def.maxMotorTorque = (float)p[22];
			def.motorSpeed = (float)p[23];
			id = b3CreateRevoluteJoint( w->id, &def );
			break;
		}

		case B3X_JOINT_SPHERICAL:
		{
			b3SphericalJointDef def = b3DefaultSphericalJointDef();
			b3x_jointBase( &def.base, &base );
			def.enableSpring = p[15] != 0.0;
			def.hertz = (float)p[16];
			def.dampingRatio = (float)p[17];
			def.enableTwistLimit = p[18] != 0.0;
			def.lowerTwistAngle = (float)p[19];
			def.upperTwistAngle = (float)p[20];
			def.enableMotor = p[21] != 0.0;
			def.maxMotorTorque = (float)p[22];
			def.enableConeLimit = p[27] != 0.0;
			def.coneAngle = (float)p[28];
			id = b3CreateSphericalJoint( w->id, &def );
			break;
		}

		case B3X_JOINT_PRISMATIC:
		{
			b3PrismaticJointDef def = b3DefaultPrismaticJointDef();
			b3x_jointBase( &def.base, &base );
			def.enableSpring = p[15] != 0.0;
			def.hertz = (float)p[16];
			def.dampingRatio = (float)p[17];
			def.enableLimit = p[18] != 0.0;
			def.lowerTranslation = (float)p[19];
			def.upperTranslation = (float)p[20];
			def.enableMotor = p[21] != 0.0;
			def.maxMotorForce = (float)p[22];
			def.motorSpeed = (float)p[23];
			id = b3CreatePrismaticJoint( w->id, &def );
			break;
		}

		case B3X_JOINT_DISTANCE:
		{
			b3DistanceJointDef def = b3DefaultDistanceJointDef();
			b3x_jointBase( &def.base, &base );
			def.length = (float)p[24];
			def.enableSpring = p[15] != 0.0;
			def.hertz = (float)p[16];
			def.dampingRatio = (float)p[17];
			def.enableLimit = p[18] != 0.0;
			def.minLength = (float)p[19];
			def.maxLength = (float)p[20];
			def.enableMotor = p[21] != 0.0;
			def.maxMotorForce = (float)p[22];
			def.motorSpeed = (float)p[23];
			id = b3CreateDistanceJoint( w->id, &def );
			break;
		}

		default:
			return 0;
	}

	if ( B3_IS_NULL( id ) )
	{
		return 0;
	}

	if ( id.index1 > w->jointCapacity )
	{
		int capacity = b3x_nextCapacity( w->jointCapacity, id.index1 );
		w->joints = b3x_grow( w->joints, sizeof( b3JointId ), w->jointCapacity, capacity );
		w->jointCapacity = capacity;
	}
	w->joints[id.index1 - 1] = id;
	return id.index1;
}

/// Destroy a joint from b3x_joint_create, waking the attached bodies.
B3X_EXPORT( b3x_joint_destroy ) void b3x_joint_destroy( B3xWorld* w, int index1 )
{
	if ( index1 < 1 || index1 > w->jointCapacity )
	{
		return;
	}

	b3JointId id = w->joints[index1 - 1];
	if ( B3_IS_NON_NULL( id ) && b3Joint_IsValid( id ) )
	{
		b3DestroyJoint( id, true );
	}
	w->joints[index1 - 1] = b3_nullJointId;
}

/// Constraint force (scratch[0..2]) and torque (scratch[3..5]) of a joint from the last step.
B3X_EXPORT( b3x_joint_reaction ) int b3x_joint_reaction( B3xWorld* w, int index1 )
{
	if ( index1 < 1 || index1 > w->jointCapacity || b3Joint_IsValid( w->joints[index1 - 1] ) == false )
	{
		return 0;
	}

	b3JointId id = w->joints[index1 - 1];
	b3Vec3 force = b3Joint_GetConstraintForce( id );
	b3Vec3 torque = b3Joint_GetConstraintTorque( id );
	w->scratch[0] = force.x;
	w->scratch[1] = force.y;
	w->scratch[2] = force.z;
	w->scratch[3] = torque.x;
	w->scratch[4] = torque.y;
	w->scratch[5] = torque.z;
	return 1;
}

/// Order-sensitive hash of every body's transform and velocity in slot order, for determinism checks.
B3X_EXPORT( b3x_world_hash ) uint32_t b3x_world_hash( B3xWorld* w )
{
	uint32_t hash = 2166136261u;
	for ( int slot = 0; slot < w->bodyCapacity; ++slot )
	{
		B3xBody* body = w->bodies + slot;
		if ( B3_IS_NULL( body->id ) )
		{
			continue;
		}

		struct
		{
			b3WorldTransform xf;
			b3Vec3 v, a;
		} state = { b3Body_GetTransform( body->id ), b3Body_GetLinearVelocity( body->id ), b3Body_GetAngularVelocity( body->id ) };
		hash = b3Hash( hash, (const uint8_t*)&state, (int)sizeof( state ) );
	}
	return hash;
}
