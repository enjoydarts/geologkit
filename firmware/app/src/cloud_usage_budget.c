#include "cloud_usage_budget.h"

#include <errno.h>
#include <stdio.h>
#include <string.h>

#define CUB_MAGIC UINT32_C(0x47435542) /* GCUB */
#define CUB_DISK_VERSION 1U
#define CUB_DAY_S UINT64_C(86400)

static int meter_index(enum gl_cub_meter meter)
{
	if (meter < GL_CUB_METER_WIFI_CELL || meter > GL_CUB_METER_GROUNDFIX) return -1;
	return (int)meter - 1;
}

static bool bounded_string(const char *s, size_t cap)
{
	return s != NULL && s[0] != '\0' && memchr(s, '\0', cap) != NULL;
}

static bool same_grant(const struct gl_cub_grant *a, const struct gl_cub_grant *b)
{
	return strcmp(a->device_id, b->device_id) == 0 &&
	       strcmp(a->period_id, b->period_id) == 0 &&
	       strcmp(a->grant_id, b->grant_id) == 0 && a->meter == b->meter &&
	       a->version == b->version && a->issued_at_utc_s == b->issued_at_utc_s &&
	       a->expires_at_utc_s == b->expires_at_utc_s &&
	       a->max_allocation == b->max_allocation && a->max_per_day == b->max_per_day &&
	       a->fallback_cooldown_s == b->fallback_cooldown_s && a->warn_only == b->warn_only;
}

uint32_t gl_cub_groundfix_cooldown_s(uint32_t grant_cooldown_s,
				     uint32_t local_cooldown_s,
				     bool long_stationary)
{
	uint32_t cooldown_s = grant_cooldown_s == 0U ?
		GL_CUB_FALLBACK_COOLDOWN_S : grant_cooldown_s;
	if (cooldown_s < GL_CUB_FALLBACK_COOLDOWN_S)
		cooldown_s = GL_CUB_FALLBACK_COOLDOWN_S;
	if (local_cooldown_s > cooldown_s) cooldown_s = local_cooldown_s;
	if (long_stationary && cooldown_s < GL_CUB_LONG_STATIONARY_COOLDOWN_S)
		cooldown_s = GL_CUB_LONG_STATIONARY_COOLDOWN_S;
	return cooldown_s;
}

int gl_cub_init(struct gl_cloud_usage_budget *s, const char *device_id,
		const char *period_id)
{
	if (s == NULL || !bounded_string(device_id, GL_CUB_DEVICE_ID_MAX + 1U) ||
	    !bounded_string(period_id, GL_CUB_PERIOD_ID_MAX + 1U)) return -EINVAL;
	memset(s, 0, sizeof(*s));
	memcpy(s->device_id, device_id, strlen(device_id) + 1U);
	memcpy(s->period_id, period_id, strlen(period_id) + 1U);
	s->magic = CUB_MAGIC;
	return 0;
}

int gl_cub_rollover_period(struct gl_cloud_usage_budget *s, const char *period_id,
			   uint64_t now, bool time_valid)
{
	if (s == NULL || s->magic != CUB_MAGIC ||
	    !bounded_string(period_id, GL_CUB_PERIOD_ID_MAX + 1U)) return -EINVAL;
	if (!time_valid || now == 0U) return -EAGAIN;
	if (now < s->last_seen_utc_s) return -ERANGE;
	if (strcmp(s->period_id, period_id) == 0) return -EALREADY;
	for (size_t i = 0; i < GL_CUB_METER_COUNT; ++i) {
		if (s->meters[i].pending) return -EINPROGRESS;
	}
	memcpy(s->period_id, period_id, strlen(period_id) + 1U);
	for (size_t i = 0; i < GL_CUB_METER_COUNT; ++i) {
		struct gl_cub_meter_state *m = &s->meters[i];
		memset(&m->grant, 0, sizeof(m->grant));
		m->grant_valid = false;
		m->total_reserved = 0U;
		m->day_reserved = 0U;
		m->day_start_utc_s = 0U;
		m->last_groundfix_utc_s = 0U;
		m->pending = false;
		memset(m->pending_attempt_id, 0, sizeof(m->pending_attempt_id));
	}
	s->last_seen_utc_s = now;
	return 0;
}

int gl_cub_install_grant(struct gl_cloud_usage_budget *s,
			 const struct gl_cub_grant *g, uint64_t now, bool time_valid)
{
	if (s == NULL || g == NULL || s->magic != CUB_MAGIC) return -EINVAL;
	int ix = meter_index(g->meter);
	if (ix < 0 || !bounded_string(g->device_id, sizeof(g->device_id)) ||
	    !bounded_string(g->period_id, sizeof(g->period_id)) ||
	    !bounded_string(g->grant_id, sizeof(g->grant_id)) || g->version == 0U ||
	    g->max_allocation == 0U || g->max_per_day == 0U ||
	    g->max_per_day > g->max_allocation) return -EINVAL;
	if (!time_valid || now == 0U) return -EAGAIN;
	if (now < s->last_seen_utc_s) return -ERANGE;
	if (strcmp(g->device_id, s->device_id) != 0 || strcmp(g->period_id, s->period_id) != 0)
		return -EACCES;
	if (g->issued_at_utc_s > now || g->expires_at_utc_s <= now ||
	    g->expires_at_utc_s <= g->issued_at_utc_s ||
	    g->expires_at_utc_s - g->issued_at_utc_s > GL_CUB_MAX_GRANT_TTL_S) return -ETIME;
	struct gl_cub_meter_state *m = &s->meters[ix];
	if (m->grant_valid) {
		if (strcmp(g->grant_id, m->grant.grant_id) == 0) {
			if (same_grant(g, &m->grant)) {
				s->last_seen_utc_s = now;
				return 0;
			}
			return -EALREADY;
		}
		if (g->version <= m->grant.version) return -ESTALE;
		if (m->pending) return -EINPROGRESS;
		/* max_allocation belongs to this grant. Preserve the daily count,
		 * attempt sequencing, and cooldown while the grant gets a fresh quota. */
		m->total_reserved = 0U;
	}
	m->grant = *g;
	m->grant_valid = true;
	s->last_seen_utc_s = now;
	return 0;
}

int gl_cub_reserve(struct gl_cloud_usage_budget *s, enum gl_cub_meter meter,
		   uint64_t now, bool time_valid, bool online,
		   char attempt_id[GL_CUB_ATTEMPT_ID_MAX + 1U])
{
	if (s == NULL || attempt_id == NULL || s->magic != CUB_MAGIC) return -EINVAL;
	attempt_id[0] = '\0';
	int ix = meter_index(meter);
	if (ix < 0) return -EINVAL;
	if (!online) return -ENETDOWN;
	if (!time_valid || now == 0U) return -EAGAIN;
	if (now < s->last_seen_utc_s) return -ERANGE;
	struct gl_cub_meter_state *m = &s->meters[ix];
	if (!m->grant_valid) return -EACCES;
	if (now < m->grant.issued_at_utc_s || now >= m->grant.expires_at_utc_s) return -ETIME;
	if (m->pending) return -EINPROGRESS;
	if (m->total_reserved >= m->grant.max_allocation) return -EDQUOT;
	uint64_t day = (now / CUB_DAY_S) * CUB_DAY_S;
	if (m->day_start_utc_s != day) {
		m->day_start_utc_s = day;
		m->day_reserved = 0U;
	}
	if (!m->grant.warn_only && m->day_reserved >= m->grant.max_per_day) return -EDQUOT;
	if (meter == GL_CUB_METER_GROUNDFIX && m->last_groundfix_utc_s != 0U) {
		uint32_t cooldown = m->grant.fallback_cooldown_s == 0U ?
			GL_CUB_FALLBACK_COOLDOWN_S : m->grant.fallback_cooldown_s;
		if (now < m->last_groundfix_utc_s || now - m->last_groundfix_utc_s < cooldown)
			return -EAGAIN;
	}
	if (m->attempt_seq == UINT32_MAX) return -EOVERFLOW;
	uint32_t seq = m->attempt_seq + 1U;
	int n = snprintf(attempt_id, GL_CUB_ATTEMPT_ID_MAX + 1U, "cub-%u-%u-%u",
		 (unsigned int)meter, (unsigned int)m->grant.version, (unsigned int)seq);
	if (n < 0 || (size_t)n > GL_CUB_ATTEMPT_ID_MAX) return -EOVERFLOW;
	m->attempt_seq = seq;
	m->total_reserved++;
	m->day_reserved++;
	m->pending = true;
	memcpy(m->pending_attempt_id, attempt_id, (size_t)n + 1U);
	if (meter == GL_CUB_METER_GROUNDFIX) m->last_groundfix_utc_s = now;
	s->last_seen_utc_s = now;
	return 0;
}

int gl_cub_reconcile(struct gl_cloud_usage_budget *s, enum gl_cub_meter meter,
		     const char *attempt_id, bool authoritative)
{
	if (s == NULL || attempt_id == NULL || s->magic != CUB_MAGIC) return -EINVAL;
	int ix = meter_index(meter);
	if (ix < 0) return -EINVAL;
	struct gl_cub_meter_state *m = &s->meters[ix];
	if (!m->pending || strcmp(attempt_id, m->pending_attempt_id) != 0) return -ENOENT;
	if (!authoritative) return -EAGAIN;
	m->pending = false;
	memset(m->pending_attempt_id, 0, sizeof(m->pending_attempt_id));
	return 0;
}

bool gl_cub_is_expired_reservation_response(unsigned int http_status,
					   const char *error_code,
					   const char *result)
{
	return http_status == 409U && error_code != NULL && result != NULL &&
		strcmp(error_code, "reservation_expired") == 0 &&
		strcmp(result, "reserved") == 0;
}

/* Explicit little-endian, fixed-size persistence format. */
struct writer { uint8_t *p; size_t n; };
struct reader { const uint8_t *p; size_t n; };
static void put_bytes(struct writer *w, const void *src, size_t n)
{ memcpy(w->p, src, n); w->p += n; w->n += n; }
static void put_u32(struct writer *w, uint32_t v)
{ uint8_t b[4] = {(uint8_t)v,(uint8_t)(v>>8),(uint8_t)(v>>16),(uint8_t)(v>>24)}; put_bytes(w,b,4); }
static void put_u64(struct writer *w, uint64_t v)
{ put_u32(w,(uint32_t)v); put_u32(w,(uint32_t)(v>>32)); }
static void get_bytes(struct reader *r, void *dst, size_t n)
{ memcpy(dst, r->p, n); r->p += n; r->n += n; }
static uint32_t get_u32(struct reader *r)
{ uint8_t b[4]; get_bytes(r,b,4); return (uint32_t)b[0]|((uint32_t)b[1]<<8)|((uint32_t)b[2]<<16)|((uint32_t)b[3]<<24); }
static uint64_t get_u64(struct reader *r)
{ uint64_t lo=get_u32(r), hi=get_u32(r); return lo|(hi<<32); }
static uint32_t crc32(const uint8_t *p, size_t n)
{
	uint32_t crc = UINT32_MAX;
	while (n-- != 0U) {
		crc ^= *p++;
		for (unsigned int i=0; i<8U; ++i) crc = (crc >> 1) ^ (UINT32_C(0xedb88320) & (uint32_t)-(int32_t)(crc & 1U));
	}
	return ~crc;
}

int gl_cub_encode(const struct gl_cloud_usage_budget *s, uint8_t out[GL_CUB_SERIALIZED_SIZE])
{
	if (s == NULL || out == NULL || s->magic != CUB_MAGIC ||
	    !bounded_string(s->device_id, sizeof(s->device_id)) ||
	    !bounded_string(s->period_id, sizeof(s->period_id))) return -EINVAL;
	memset(out, 0, GL_CUB_SERIALIZED_SIZE);
	struct writer w = {out,0};
	put_u32(&w,CUB_MAGIC); put_u32(&w,CUB_DISK_VERSION); put_u64(&w,s->last_seen_utc_s);
	put_bytes(&w,s->device_id,sizeof(s->device_id)); put_bytes(&w,s->period_id,sizeof(s->period_id));
	for (size_t i=0; i<GL_CUB_METER_COUNT; ++i) {
		const struct gl_cub_meter_state *m=&s->meters[i];
		uint8_t valid=m->grant_valid?1U:0U, pending=m->pending?1U:0U;
		uint8_t warn=m->grant.warn_only?1U:0U;
		put_bytes(&w,&valid,1); put_bytes(&w,&pending,1); put_bytes(&w,&warn,1);
		put_bytes(&w,m->grant.device_id,sizeof(m->grant.device_id));
		put_bytes(&w,m->grant.period_id,sizeof(m->grant.period_id));
		put_bytes(&w,m->grant.grant_id,sizeof(m->grant.grant_id));
		put_u32(&w,(uint32_t)m->grant.meter); put_u32(&w,m->grant.version);
		put_u64(&w,m->grant.issued_at_utc_s); put_u64(&w,m->grant.expires_at_utc_s);
		put_u32(&w,m->grant.max_allocation); put_u32(&w,m->grant.max_per_day);
		put_u32(&w,m->grant.fallback_cooldown_s); put_u32(&w,m->total_reserved);
		put_u32(&w,m->day_reserved); put_u64(&w,m->day_start_utc_s);
		put_u64(&w,m->last_groundfix_utc_s); put_u32(&w,m->attempt_seq);
		put_bytes(&w,m->pending_attempt_id,sizeof(m->pending_attempt_id));
	}
	if (w.n + 4U > GL_CUB_SERIALIZED_SIZE) return -EOVERFLOW;
	uint32_t sum=crc32(out,w.n); put_u32(&w,sum);
	return 0;
}

int gl_cub_decode(struct gl_cloud_usage_budget *s, const uint8_t in[GL_CUB_SERIALIZED_SIZE])
{
	if (s == NULL || in == NULL) return -EINVAL;
	struct reader r={in,0};
	uint32_t magic=get_u32(&r), version=get_u32(&r);
	if (magic != CUB_MAGIC || version != CUB_DISK_VERSION) return -EPROTONOSUPPORT;
	struct gl_cloud_usage_budget tmp={0};
	tmp.magic=magic; tmp.last_seen_utc_s=get_u64(&r);
	get_bytes(&r,tmp.device_id,sizeof(tmp.device_id)); get_bytes(&r,tmp.period_id,sizeof(tmp.period_id));
	if (!bounded_string(tmp.device_id,sizeof(tmp.device_id)) ||
	    !bounded_string(tmp.period_id,sizeof(tmp.period_id))) return -EBADMSG;
	for (size_t i=0; i<GL_CUB_METER_COUNT; ++i) {
		struct gl_cub_meter_state *m=&tmp.meters[i]; uint8_t valid=0,pending=0;
		uint8_t warn=0;
		get_bytes(&r,&valid,1); get_bytes(&r,&pending,1); get_bytes(&r,&warn,1);
		if (valid > 1U || pending > 1U || warn > 1U) return -EBADMSG;
		m->grant_valid=valid != 0U; m->pending=pending != 0U; m->grant.warn_only=warn != 0U;
		get_bytes(&r,m->grant.device_id,sizeof(m->grant.device_id));
		get_bytes(&r,m->grant.period_id,sizeof(m->grant.period_id));
		get_bytes(&r,m->grant.grant_id,sizeof(m->grant.grant_id));
		m->grant.meter=(enum gl_cub_meter)get_u32(&r); m->grant.version=get_u32(&r);
		m->grant.issued_at_utc_s=get_u64(&r); m->grant.expires_at_utc_s=get_u64(&r);
		m->grant.max_allocation=get_u32(&r); m->grant.max_per_day=get_u32(&r);
		m->grant.fallback_cooldown_s=get_u32(&r); m->total_reserved=get_u32(&r);
		m->day_reserved=get_u32(&r); m->day_start_utc_s=get_u64(&r);
		m->last_groundfix_utc_s=get_u64(&r); m->attempt_seq=get_u32(&r);
		get_bytes(&r,m->pending_attempt_id,sizeof(m->pending_attempt_id));
		if (m->grant_valid && (meter_index(m->grant.meter)!=(int)i ||
		    !bounded_string(m->grant.device_id,sizeof(m->grant.device_id)) ||
		    !bounded_string(m->grant.period_id,sizeof(m->grant.period_id)) ||
		    !bounded_string(m->grant.grant_id,sizeof(m->grant.grant_id)) ||
		    strcmp(m->grant.device_id,tmp.device_id)!=0 || strcmp(m->grant.period_id,tmp.period_id)!=0 ||
		    m->grant.max_allocation==0U || m->total_reserved>m->grant.max_allocation)) return -EBADMSG;
		if (m->pending != bounded_string(m->pending_attempt_id,sizeof(m->pending_attempt_id))) return -EBADMSG;
	}
	uint32_t stored=get_u32(&r);
	if (stored != crc32(in,r.n-4U)) return -EBADMSG;
	*s=tmp;
	return 0;
}
