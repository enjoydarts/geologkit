#include "device_identity_store.h"
#include <errno.h>
#include <stddef.h>
#include <string.h>
#include <zephyr/sys/crc.h>
#include <zephyr/drivers/flash.h>
#include <zephyr/storage/flash_map.h>

#define IDENTITY_RECORD_ID 0x7400U
#define IDENTITY_REBIND_RECORD_ID 0x7401U
#define IDENTITY_MAGIC 0x47494431U
#define IDENTITY_VERSION 1U

struct identity_record {
	uint32_t magic;
	uint16_t version;
	uint16_t length;
	char uuid[GL_PROVISION_UUID_LEN + 1U];
	uint8_t profile;
	char apn[GL_PROVISION_APN_MAX + 1U];
	uint8_t sim_digest[32];
	uint8_t public_der[GL_DEVICE_IDENTITY_PUBLIC_DER_MAX];
	uint16_t public_der_len;
	uint8_t state;
	uint8_t started;
	uint32_t crc;
} __packed;

static bool uuid_valid(const char *u)
{
	if (!u || strnlen(u, GL_PROVISION_UUID_LEN + 1U) != GL_PROVISION_UUID_LEN) return false;
	for (size_t i = 0; i < GL_PROVISION_UUID_LEN; ++i) {
		if (i == 8 || i == 13 || i == 18 || i == 23) { if (u[i] != '-') return false; }
		else if (!((u[i] >= '0' && u[i] <= '9') || (u[i] >= 'a' && u[i] <= 'f') ||
			   (u[i] >= 'A' && u[i] <= 'F'))) return false;
	}
	return true;
}

static bool binding_valid(enum gl_provision_profile p, const char *apn)
{
	if (!apn || strnlen(apn, GL_PROVISION_APN_MAX + 1U) > GL_PROVISION_APN_MAX) return false;
	if (p == GL_PROVISION_PROFILE_SORACOM) return strcmp(apn, "soracom.io") == 0;
	if (p == GL_PROVISION_PROFILE_ONOMONDO_PRODUCTION) return strcmp(apn, "onomondo") == 0;
	return false; /* Never persist trial provisioning. */
}

static bool der_valid(const uint8_t *d, size_t n)
{
	if (!d || n < 2U || n > GL_DEVICE_IDENTITY_PUBLIC_DER_MAX || d[0] != 0x30U) return false;
	size_t h = 2U, body;
	if (!(d[1] & 0x80U)) body = d[1];
	else {
		unsigned int k = d[1] & 0x7fU;
		if (!k || k > sizeof(size_t) || n < 2U + k || d[2] == 0U) return false;
		h += k; body = 0U;
		for (unsigned int i = 0; i < k; ++i) body = (body << 8) | d[2U + i];
		if (body < 128U) return false;
	}
	return h + body == n;
}

static uint32_t rec_crc(const struct identity_record *r)
{
	return crc32_ieee((const uint8_t *)r, offsetof(struct identity_record, crc));
}

static int rec_valid(const struct identity_record *r)
{
	if (r->magic != IDENTITY_MAGIC || r->version != IDENTITY_VERSION ||
	    r->length != sizeof(*r) || r->crc != rec_crc(r) ||
	    !uuid_valid(r->uuid) || !binding_valid(r->profile, r->apn) ||
	    (r->state != GL_IDENTITY_STORE_PENDING && r->state != GL_IDENTITY_STORE_ACTIVE) ||
	    r->started > 1U || r->public_der_len > sizeof(r->public_der)) return -EBADMSG;
	if (r->state == GL_IDENTITY_STORE_PENDING && r->started) return -EBADMSG;
	if (r->public_der_len && !der_valid(r->public_der, r->public_der_len)) return -EBADMSG;
	if (r->state == GL_IDENTITY_STORE_ACTIVE && !r->public_der_len) return -EBADMSG;
	return 0;
}

static int rec_read_at(struct gl_device_identity_store *s, uint16_t id, struct identity_record *r)
{
	ssize_t n = nvs_read(&s->fs, id, r, sizeof(*r));
	if (n < 0) return (int)n;
	return (size_t)n == sizeof(*r) ? rec_valid(r) : -EBADMSG;
}

static int rec_read(struct gl_device_identity_store *s, struct identity_record *r)
{
	return rec_read_at(s, IDENTITY_RECORD_ID, r);
}

static int rec_write_at(struct gl_device_identity_store *s, uint16_t id,
			struct identity_record *r)
{
	r->magic = IDENTITY_MAGIC; r->version = IDENTITY_VERSION; r->length = sizeof(*r);
	r->crc = rec_crc(r);
	ssize_t n = nvs_write(&s->fs, id, r, sizeof(*r));
	return n < 0 ? (int)n : ((size_t)n == sizeof(*r) || n == 0 ? 0 : -EIO);
}

static int rec_write(struct gl_device_identity_store *s, struct identity_record *r)
{
	return rec_write_at(s, IDENTITY_RECORD_ID, r);
}

static int usable(struct gl_device_identity_store *s)
{
	return s && s->initialized && s->area ? 0 : -EINVAL;
}

int gl_identity_store_init(struct gl_device_identity_store *s, uint8_t partition_id)
{
	if (!s) return -EINVAL;
	memset(s, 0, sizeof(*s));
	int rc = flash_area_open(partition_id, &s->area);
	if (rc) return rc;
	if (!flash_area_device_is_ready(s->area)) { rc = -ENODEV; goto fail; }
	struct flash_pages_info page;
	rc = flash_get_page_info_by_offs(s->area->fa_dev, s->area->fa_off, &page);
	if (rc) goto fail;
	size_t sectors = page.size ? s->area->fa_size / page.size : 0U;
	if (!page.size || s->area->fa_off % page.size || s->area->fa_size % page.size ||
	    sectors < 3U || page.size > UINT16_MAX || sectors > UINT16_MAX) {
		rc = -EINVAL; goto fail;
	}
	s->fs.flash_device = s->area->fa_dev;
	s->fs.offset = s->area->fa_off;
	s->fs.sector_size = page.size;
	s->fs.sector_count = sectors;
	rc = nvs_mount(&s->fs);
	if (rc) goto fail;
	k_mutex_init(&s->lock);
	s->initialized = true;
	return 0;
fail:
	flash_area_close(s->area); s->area = NULL; return rc;
}

void gl_identity_store_close(struct gl_device_identity_store *s)
{
	if (s && s->area) { s->initialized = false; flash_area_close(s->area); s->area = NULL; }
}

int gl_identity_store_load(struct gl_device_identity_store *s,
			   struct gl_device_identity_snapshot *out)
{
	if (usable(s) || !out) return -EINVAL;
	struct identity_record r;
	k_mutex_lock(&s->lock, K_FOREVER);
	int rc = rec_read(s, &r);
	if (!rc) {
		memset(out, 0, sizeof(*out));
		memcpy(out->device_uuid, r.uuid, sizeof(r.uuid));
		out->profile = (enum gl_provision_profile)r.profile;
		memcpy(out->apn, r.apn, sizeof(r.apn));
		memcpy(out->sim_digest, r.sim_digest, sizeof(r.sim_digest));
		memcpy(out->public_der, r.public_der, sizeof(r.public_der));
		out->public_der_len = r.public_der_len;
		out->state = (enum gl_identity_store_state)r.state;
		out->started = r.started != 0U;
	} else memset(out, 0, sizeof(*out));
	k_mutex_unlock(&s->lock);
	memset(&r, 0, sizeof(r));
	return rc;
}

int gl_identity_store_begin_pending(struct gl_device_identity_store *s, const char *uuid,
				    enum gl_provision_profile profile, const char *apn,
				    const uint8_t sim_digest[32])
{
	if (usable(s) || !uuid_valid(uuid) || !binding_valid(profile, apn) || !sim_digest) return -EINVAL;
	struct identity_record r;
	k_mutex_lock(&s->lock, K_FOREVER);
	int rc = rec_read(s, &r);
	if (!rc) {
		if (strcmp(r.uuid, uuid) || r.profile != profile || strcmp(r.apn, apn) ||
		    memcmp(r.sim_digest, sim_digest, 32U)) rc = -EPERM;
		else if (r.state == GL_IDENTITY_STORE_ACTIVE) rc = -EALREADY;
		/* An exact matching pending request is safe to resume. */
	} else if (rc == -ENOENT) {
		memset(&r, 0, sizeof(r));
		strcpy(r.uuid, uuid); r.profile = (uint8_t)profile; strcpy(r.apn, apn);
		memcpy(r.sim_digest, sim_digest, 32U); r.state = GL_IDENTITY_STORE_PENDING;
		rc = rec_write(s, &r);
	}
	k_mutex_unlock(&s->lock);
	memset(&r, 0, sizeof(r));
	return rc;
}

int gl_identity_store_store_public_der(struct gl_device_identity_store *s,
				       const uint8_t *der, size_t der_len)
{
	if (usable(s) || !der_valid(der, der_len)) return -EINVAL;
	struct identity_record r;
	k_mutex_lock(&s->lock, K_FOREVER);
	int rc = rec_read(s, &r);
	if (!rc && r.state != GL_IDENTITY_STORE_PENDING) rc = -EPERM;
	if (!rc && r.public_der_len) {
		rc = r.public_der_len == der_len && !memcmp(r.public_der, der, der_len) ? 0 : -EPERM;
	} else if (!rc) {
		memcpy(r.public_der, der, der_len); r.public_der_len = (uint16_t)der_len;
		rc = rec_write(s, &r);
	}
	k_mutex_unlock(&s->lock);
	memset(&r, 0, sizeof(r));
	return rc;
}

int gl_identity_store_begin_rebind(struct gl_device_identity_store *s, const char *uuid,
				   enum gl_provision_profile profile, const char *apn,
				   const uint8_t sim_digest[32])
{
	if (usable(s) || !uuid_valid(uuid) || !binding_valid(profile, apn) || !sim_digest)
		return -EINVAL;
	struct identity_record active, pending;
	k_mutex_lock(&s->lock, K_FOREVER);
	int rc = rec_read(s, &active);
	if (!rc && (active.state != GL_IDENTITY_STORE_ACTIVE || active.started ||
		    strcmp(active.uuid, uuid) != 0)) rc = -EPERM;
	if (!rc && active.profile == (uint8_t)profile && strcmp(active.apn, apn) == 0 &&
	    memcmp(active.sim_digest, sim_digest, 32U) == 0) rc = -EALREADY;
	if (!rc) {
		int pending_rc = rec_read_at(s, IDENTITY_REBIND_RECORD_ID, &pending);
		if (pending_rc != 0 && pending_rc != -ENOENT) rc = pending_rc;
		else if (pending_rc == 0 &&
			 (pending.state != GL_IDENTITY_STORE_PENDING ||
			  strcmp(pending.uuid, uuid) != 0)) rc = -EBADMSG;
	}
	if (!rc) {
		memset(&pending, 0, sizeof(pending));
		strcpy(pending.uuid, uuid);
		pending.profile = (uint8_t)profile;
		strcpy(pending.apn, apn);
		memcpy(pending.sim_digest, sim_digest, 32U);
		memcpy(pending.public_der, active.public_der, active.public_der_len);
		pending.public_der_len = active.public_der_len;
		pending.state = GL_IDENTITY_STORE_PENDING;
		pending.started = 0U;
		rc = rec_write_at(s, IDENTITY_REBIND_RECORD_ID, &pending);
	}
	k_mutex_unlock(&s->lock);
	memset(&active, 0, sizeof(active));
	memset(&pending, 0, sizeof(pending));
	return rc;
}

int gl_identity_store_load_rebind(struct gl_device_identity_store *s,
				  struct gl_device_identity_snapshot *out)
{
	if (usable(s) || !out) return -EINVAL;
	struct identity_record pending;
	k_mutex_lock(&s->lock, K_FOREVER);
	int rc = rec_read_at(s, IDENTITY_REBIND_RECORD_ID, &pending);
	if (!rc && pending.state != GL_IDENTITY_STORE_PENDING) rc = -EBADMSG;
	if (!rc) {
		memset(out, 0, sizeof(*out));
		memcpy(out->device_uuid, pending.uuid, sizeof(pending.uuid));
		out->profile = (enum gl_provision_profile)pending.profile;
		memcpy(out->apn, pending.apn, sizeof(pending.apn));
		memcpy(out->sim_digest, pending.sim_digest, sizeof(pending.sim_digest));
		memcpy(out->public_der, pending.public_der, sizeof(pending.public_der));
		out->public_der_len = pending.public_der_len;
		out->state = GL_IDENTITY_STORE_PENDING;
	} else memset(out, 0, sizeof(*out));
	k_mutex_unlock(&s->lock);
	memset(&pending, 0, sizeof(pending));
	return rc;
}

int gl_identity_store_activate_rebind(struct gl_device_identity_store *s, bool ack, bool start,
				      const char *uuid, const uint8_t sim_digest[32])
{
	if (usable(s) || !ack || !start || !uuid_valid(uuid) || !sim_digest) return -EACCES;
	struct identity_record active, pending;
	k_mutex_lock(&s->lock, K_FOREVER);
	int rc = rec_read(s, &active);
	if (!rc && (active.state != GL_IDENTITY_STORE_ACTIVE || active.started ||
		    strcmp(active.uuid, uuid) != 0)) rc = -EPERM;
	if (!rc) rc = rec_read_at(s, IDENTITY_REBIND_RECORD_ID, &pending);
	if (!rc && (pending.state != GL_IDENTITY_STORE_PENDING ||
		    strcmp(pending.uuid, uuid) != 0 ||
		    memcmp(pending.sim_digest, sim_digest, 32U) != 0 ||
		    pending.public_der_len != active.public_der_len ||
		    memcmp(pending.public_der, active.public_der, active.public_der_len) != 0))
		rc = -EPERM;
	if (!rc) {
		pending.state = GL_IDENTITY_STORE_ACTIVE;
		pending.started = 1U;
		rc = rec_write(s, &pending); /* Single-record promotion keeps old state until ACK+START. */
		if (!rc) {
			/* A leftover candidate is ignored after promotion and can be replaced on retry. */
			(void)nvs_delete(&s->fs, IDENTITY_REBIND_RECORD_ID);
		}
	}
	k_mutex_unlock(&s->lock);
	memset(&active, 0, sizeof(active));
	memset(&pending, 0, sizeof(pending));
	return rc;
}

int gl_identity_store_cancel_rebind(struct gl_device_identity_store *s)
{
	if (usable(s)) return -EINVAL;
	k_mutex_lock(&s->lock, K_FOREVER);
	int rc = nvs_delete(&s->fs, IDENTITY_REBIND_RECORD_ID);
	if (rc == -ENOENT) rc = 0;
	k_mutex_unlock(&s->lock);
	return rc;
}

int gl_identity_store_activate(struct gl_device_identity_store *s, bool ack, bool start,
			      const char *uuid, const uint8_t sim_digest[32])
{
	if (usable(s) || !ack || !start || !uuid_valid(uuid) || !sim_digest) return -EACCES;
	struct identity_record r;
	k_mutex_lock(&s->lock, K_FOREVER);
	int rc = rec_read(s, &r);
	if (!rc && (r.state != GL_IDENTITY_STORE_PENDING || strcmp(r.uuid, uuid) ||
		    memcmp(r.sim_digest, sim_digest, 32U) || !r.public_der_len)) rc = -EPERM;
	if (!rc) { r.state = GL_IDENTITY_STORE_ACTIVE; r.started = 1U; rc = rec_write(s, &r); }
	k_mutex_unlock(&s->lock);
	memset(&r, 0, sizeof(r));
	return rc;
}

int gl_identity_store_start(struct gl_device_identity_store *s, bool explicit_start)
{
	if (usable(s) || !explicit_start) return -EACCES;
	struct identity_record r;
	k_mutex_lock(&s->lock, K_FOREVER);
	int rc = rec_read(s, &r);
	if (!rc && r.state != GL_IDENTITY_STORE_ACTIVE) rc = -EPERM;
	if (!rc) { r.started = 1U; rc = rec_write(s, &r); }
	k_mutex_unlock(&s->lock);
	memset(&r, 0, sizeof(r));
	return rc;
}

int gl_identity_store_stop(struct gl_device_identity_store *s)
{
	if (usable(s)) return -EINVAL;
	struct identity_record r;
	k_mutex_lock(&s->lock, K_FOREVER);
	int rc = rec_read(s, &r);
	if (!rc && r.started) { r.started = 0U; rc = rec_write(s, &r); }
	k_mutex_unlock(&s->lock);
	memset(&r, 0, sizeof(r));
	return rc;
}

int gl_identity_store_clear(struct gl_device_identity_store *s)
{
	if (usable(s)) return -EINVAL;
	k_mutex_lock(&s->lock, K_FOREVER);
	int rc = nvs_delete(&s->fs, IDENTITY_RECORD_ID);
	if (rc == -ENOENT) rc = 0;
	int pending_rc = nvs_delete(&s->fs, IDENTITY_REBIND_RECORD_ID);
	if (pending_rc == -ENOENT) pending_rc = 0;
	if (!rc) rc = pending_rc;
	k_mutex_unlock(&s->lock);
	return rc;
}
