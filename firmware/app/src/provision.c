#include "provision.h"
#include "gnss.h"
#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY) && CONFIG_GEOLOGKIT_DEVICE_IDENTITY
#include "device_identity.h"
#include "device_identity_store.h"
#endif

#include <errno.h>
#include <stdbool.h>
#include <string.h>
#include <zephyr/kernel.h>
#include <modem/lte_lc.h>
#include <nrf_modem_at.h>
#include <psa/crypto.h>
#include <ocrypto_sha256.h>

#include <modem/modem_key_mgmt.h>
#include <zephyr/device.h>
#include <zephyr/devicetree.h>
#include <zephyr/drivers/uart.h>
#include <zephyr/sys/ring_buffer.h>
#include <zephyr/data/json.h>
#include <zephyr/sys/util.h>
#include <zephyr/random/random.h>
#include <zephyr/sys/printk.h>
#include <zephyr/drivers/flash.h>
#include <zephyr/storage/flash_map.h>
#include <zephyr/fs/nvs.h>
#include <pm_config.h>
#if defined(CONFIG_GEOLOGKIT_CREDENTIAL_VAULT) && CONFIG_GEOLOGKIT_CREDENTIAL_VAULT
#include <tfm_crypto_defs.h>
#endif

static K_MUTEX_DEFINE(provision_lock);
static struct gl_provision_snapshot provisioned;
static uint8_t sim_digest[32];
static bool provisioned_valid;
static bool busy;
static bool trial_expired;
static int read_sim_digest(uint8_t digest[32]);

static int read_sim_digest_retry(uint8_t digest[32])
{
	int rc = -EIO;
	for (unsigned int attempt = 0U; attempt < 3U; ++attempt) {
		rc = read_sim_digest(digest);
		if (rc == 0) return 0;
		memset(digest, 0, 32U);
		if (attempt < 2U) k_sleep(K_MSEC(500));
	}
	return rc;
}

#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY) && CONFIG_GEOLOGKIT_DEVICE_IDENTITY
static struct gl_device_identity_store identity_store;
static bool identity_store_ready;

static int identity_store_open(void)
{
	if (identity_store_ready) return 0;
	int rc = gl_identity_store_init(&identity_store, PM_GEOLOGKIT_IDENTITY_ID);
	if (!rc) identity_store_ready = true;
	return rc;
}

static int identity_restore_active(void)
{
	int rc = identity_store_open();
	if (rc) return rc;
	struct gl_device_identity_snapshot stored;
	rc = gl_identity_store_load(&identity_store, &stored);
	if (rc) return rc;
	if (stored.state != GL_IDENTITY_STORE_ACTIVE) {
		memset(&stored, 0, sizeof(stored));
		return -ENOENT;
	}

	int pause_rc = gl_gnss_tracking_pause();
	rc = lte_lc_func_mode_set(LTE_LC_FUNC_MODE_OFFLINE);
	if (rc) goto restore;
	bool key_exists = false, ca_exists = false;
	rc = modem_key_mgmt_exists(GL_DEVICE_IDENTITY_SEC_TAG,
				   MODEM_KEY_MGMT_CRED_TYPE_PRIVATE_CERT, &key_exists);
	if (!rc) rc = modem_key_mgmt_exists(GL_PROVISION_CA_SEC_TAG,
						MODEM_KEY_MGMT_CRED_TYPE_CA_CHAIN, &ca_exists);
	if (!rc && (!key_exists || !ca_exists)) rc = -ENOENT;
	uint8_t current_digest[32] = {0};
	if (!rc) rc = read_sim_digest_retry(current_digest);
	if (!rc && memcmp(current_digest, stored.sim_digest, sizeof(current_digest)) != 0) rc = -EPERM;
	memset(current_digest, 0, sizeof(current_digest));
restore:
	{
		int restore_rc = lte_lc_func_mode_set(LTE_LC_FUNC_MODE_ACTIVATE_GNSS);
		if (restore_rc && !rc) rc = restore_rc;
		if (!restore_rc && pause_rc != -EINVAL) {
			restore_rc = gl_gnss_tracking_resume();
			if (restore_rc && !rc) rc = restore_rc;
		}
	}
	if (!rc) {
		k_mutex_lock(&provision_lock, K_FOREVER);
		memset(&provisioned, 0, sizeof(provisioned));
		strcpy(provisioned.device_uuid, stored.device_uuid);
		strcpy(provisioned.apn, stored.apn);
		strcpy(provisioned.rat, "lte-m");
		provisioned.profile = stored.profile;
		provisioned.trial_only = false;
		provisioned.ca_sec_tag = GL_PROVISION_CA_SEC_TAG;
		provisioned.sim_binding_valid = true;
		provisioned.identity_auth = true;
		provisioned.identity_pending = false;
		provisioned.send_enabled = stored.started;
		memcpy(sim_digest, stored.sim_digest, sizeof(sim_digest));
		provisioned_valid = true;
		k_mutex_unlock(&provision_lock);
	}
	memset(&stored, 0, sizeof(stored));
	return rc;
}
#endif

#if defined(CONFIG_GEOLOGKIT_CREDENTIAL_VAULT) && CONFIG_GEOLOGKIT_CREDENTIAL_VAULT
#define VAULT_RECORD_ID 0x7300U
#define VAULT_MAGIC 0x47505631U
#define VAULT_AAD "GeoLogKit credential vault v1"
#define VAULT_NONCE_SIZE 12U
#define VAULT_TAG_SIZE 16U

static const struct flash_area *credential_area;
static struct nvs_fs credential_fs;
static bool credential_fs_ready;

static bool uuid_valid(const char *s);
static int read_sim_digest(uint8_t digest[32]);

struct vault_plain {
	uint32_t magic;
	uint8_t profile;
	uint8_t started;
	char uuid[GL_PROVISION_UUID_LEN + 1U];
	char token[GL_PROVISION_TOKEN_MAX + 1U];
	char apn[GL_PROVISION_APN_MAX + 1U];
	char rat[8];
	uint8_t sim_digest[32];
} __packed;

struct vault_record {
	uint32_t magic;
	uint8_t nonce[VAULT_NONCE_SIZE];
	uint8_t ciphertext[sizeof(struct vault_plain) + VAULT_TAG_SIZE];
} __packed;

static psa_status_t vault_key_create(psa_key_id_t *key)
{
	psa_key_derivation_operation_t op = PSA_KEY_DERIVATION_OPERATION_INIT;
	psa_key_attributes_t attr = PSA_KEY_ATTRIBUTES_INIT;
	psa_status_t status = psa_key_derivation_setup(&op, PSA_ALG_HKDF(PSA_ALG_SHA_256));
	if (status == PSA_SUCCESS)
		status = psa_key_derivation_input_key(&op, PSA_KEY_DERIVATION_INPUT_SECRET,
						      TFM_BUILTIN_KEY_ID_HUK);
	if (status == PSA_SUCCESS)
		status = psa_key_derivation_input_bytes(&op, PSA_KEY_DERIVATION_INPUT_INFO,
							(const uint8_t *)"GeoLogKit credential vault v1",
							sizeof("GeoLogKit credential vault v1") - 1U);
	psa_set_key_type(&attr, PSA_KEY_TYPE_AES);
	psa_set_key_bits(&attr, 256U);
	psa_set_key_usage_flags(&attr, PSA_KEY_USAGE_ENCRYPT | PSA_KEY_USAGE_DECRYPT);
	psa_set_key_algorithm(&attr, PSA_ALG_GCM);
	psa_set_key_lifetime(&attr, PSA_KEY_LIFETIME_VOLATILE);
	if (status == PSA_SUCCESS) status = psa_key_derivation_output_key(&attr, &op, key);
	psa_key_derivation_abort(&op);
	psa_reset_key_attributes(&attr);
	return status;
}

static int vault_fs_init(void)
{
	if (credential_fs_ready) return 0;
	int rc = flash_area_open(PM_GEOLOGKIT_CREDENTIALS_ID, &credential_area);
	if (rc) return rc;
	if (!flash_area_device_is_ready(credential_area)) { rc = -ENODEV; goto fail; }
	struct flash_pages_info page;
	rc = flash_get_page_info_by_offs(credential_area->fa_dev, credential_area->fa_off, &page);
	if (rc) goto fail;
	if (!page.size || credential_area->fa_off % page.size || credential_area->fa_size % page.size ||
	    credential_area->fa_size / page.size < 3U || page.size > UINT16_MAX) { rc = -EINVAL; goto fail; }
	credential_fs.flash_device = credential_area->fa_dev;
	credential_fs.offset = credential_area->fa_off;
	credential_fs.sector_size = page.size;
	credential_fs.sector_count = credential_area->fa_size / page.size;
	rc = nvs_mount(&credential_fs);
	if (rc) goto fail;
	credential_fs_ready = true;
	return 0;
fail:
	flash_area_close(credential_area);
	credential_area = NULL;
	return rc;
}

static int vault_write(bool started)
{
	int rc = vault_fs_init();
	if (rc) return rc;
	struct vault_plain plain = {0};
	struct vault_record record = { .magic = VAULT_MAGIC };
	plain.magic = VAULT_MAGIC;
	plain.profile = (uint8_t)provisioned.profile;
	plain.started = started && !provisioned.trial_only;
	strcpy(plain.uuid, provisioned.device_uuid);
	strcpy(plain.token, provisioned.bearer_token);
	strcpy(plain.apn, provisioned.apn);
	strcpy(plain.rat, provisioned.rat);
	memcpy(plain.sim_digest, sim_digest, sizeof(plain.sim_digest));
	psa_key_id_t key = PSA_KEY_ID_NULL;
	psa_status_t st = psa_crypto_init();
	if (st == PSA_SUCCESS) st = vault_key_create(&key);
	if (st == PSA_SUCCESS) st = psa_generate_random(record.nonce, sizeof(record.nonce));
	size_t out_len = 0;
	if (st == PSA_SUCCESS) st = psa_aead_encrypt(key, PSA_ALG_GCM, record.nonce,
							   sizeof(record.nonce),
							   (const uint8_t *)VAULT_AAD, sizeof(VAULT_AAD) - 1U,
							   (const uint8_t *)&plain, sizeof(plain), record.ciphertext,
							   sizeof(record.ciphertext), &out_len);
	if (key != PSA_KEY_ID_NULL) (void)psa_destroy_key(key);
	if (st == PSA_SUCCESS && out_len == sizeof(record.ciphertext)) {
		ssize_t n = nvs_write(&credential_fs, VAULT_RECORD_ID, &record, sizeof(record));
		rc = n < 0 ? (int)n : ((size_t)n == sizeof(record) || n == 0 ? 0 : -EIO);
	} else rc = -EACCES;
	memset(&plain, 0, sizeof(plain));
	memset(&record, 0, sizeof(record));
	return rc;
}

static int vault_restore(void)
{
	int rc = vault_fs_init();
	if (rc) return rc;
	struct vault_record record = {0};
	ssize_t n = nvs_read(&credential_fs, VAULT_RECORD_ID, &record, sizeof(record));
	if (n < 0) return (int)n;
	if ((size_t)n != sizeof(record) || record.magic != VAULT_MAGIC) { rc = -EBADMSG; goto done; }
	struct vault_plain plain = {0};
	psa_key_id_t key = PSA_KEY_ID_NULL;
	psa_status_t st = psa_crypto_init();
	if (st == PSA_SUCCESS) st = vault_key_create(&key);
	size_t out_len = 0;
	if (st == PSA_SUCCESS) st = psa_aead_decrypt(key, PSA_ALG_GCM, record.nonce,
							   sizeof(record.nonce),
							   (const uint8_t *)VAULT_AAD, sizeof(VAULT_AAD) - 1U,
							   record.ciphertext, sizeof(record.ciphertext),
							   (uint8_t *)&plain, sizeof(plain), &out_len);
	if (key != PSA_KEY_ID_NULL) (void)psa_destroy_key(key);
	if (st != PSA_SUCCESS || out_len != sizeof(plain) || plain.magic != VAULT_MAGIC ||
	    plain.profile > GL_PROVISION_PROFILE_ONOMONDO_PRODUCTION ||
	    !uuid_valid(plain.uuid) ||
	    strnlen(plain.token, sizeof(plain.token)) < 43U ||
	    strnlen(plain.token, sizeof(plain.token)) > GL_PROVISION_TOKEN_MAX ||
	    strnlen(plain.apn, sizeof(plain.apn)) >= sizeof(plain.apn) ||
	    strnlen(plain.rat, sizeof(plain.rat)) >= sizeof(plain.rat) ||
	    strcmp(plain.rat, "lte-m") != 0 ||
	    (plain.profile == GL_PROVISION_PROFILE_SORACOM && strcmp(plain.apn, "soracom.io") != 0) ||
	    ((plain.profile == GL_PROVISION_PROFILE_ONOMONDO_TRIAL ||
	      plain.profile == GL_PROVISION_PROFILE_ONOMONDO_PRODUCTION) && strcmp(plain.apn, "onomondo") != 0)) {
		rc = -EACCES;
		goto clear_plain;
	}
	for (size_t i = 0; plain.token[i] != '\0'; i++) {
		unsigned char ch = (unsigned char)plain.token[i];
		if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
		      (ch >= '0' && ch <= '9') || strchr("._~+/=-", ch) != NULL)) {
			rc = -EACCES;
			goto clear_plain;
		}
	}
	uint8_t current_digest[32] = {0};
	rc = read_sim_digest(current_digest);
	if (!rc && memcmp(current_digest, plain.sim_digest, sizeof(current_digest)) != 0) rc = -EPERM;
	memset(current_digest, 0, sizeof(current_digest));
	if (rc) goto clear_plain;
	bool ca_exists = false;
	rc = modem_key_mgmt_exists(GL_PROVISION_CA_SEC_TAG, MODEM_KEY_MGMT_CRED_TYPE_CA_CHAIN,
				   &ca_exists);
	if (rc || !ca_exists) { if (!rc) rc = -ENOENT; goto clear_plain; }
	memset(&provisioned, 0, sizeof(provisioned));
	strcpy(provisioned.device_uuid, plain.uuid);
	strcpy(provisioned.bearer_token, plain.token);
	strcpy(provisioned.apn, plain.apn);
	strcpy(provisioned.rat, plain.rat);
	provisioned.profile = (enum gl_provision_profile)plain.profile;
	provisioned.ca_sec_tag = GL_PROVISION_CA_SEC_TAG;
	provisioned.trial_only = provisioned.profile == GL_PROVISION_PROFILE_ONOMONDO_TRIAL;
	provisioned.trial_budget_ms = provisioned.trial_only ? GL_ONOMONDO_TRIAL_BUDGET_MS : 0U;
	provisioned.sim_binding_valid = true;
	provisioned.send_enabled = plain.started && !provisioned.trial_only;
	memcpy(sim_digest, plain.sim_digest, sizeof(sim_digest));
	provisioned_valid = true;
	rc = 0;
clear_plain:
	memset(&plain, 0, sizeof(plain));
done:
	memset(&record, 0, sizeof(record));
	return rc;
}
#endif
static const struct device *const provision_uart = DEVICE_DT_GET(DT_CHOSEN(zephyr_console));
static uint8_t rx_payload[GL_PROVISION_FRAME_MAX];
static uint8_t uart_rx_storage[GL_PROVISION_FRAME_MAX + 16U];
static struct ring_buf uart_rx_ring;
static atomic_t uart_rx_overflow;
static struct gl_provision_config rx_config;
static atomic_t receiver_started;
K_SEM_DEFINE(receiver_sem, 0, 1);

static const struct json_obj_descr provision_descr[] = {
	JSON_OBJ_DESCR_PRIM(struct gl_provision_config, device_uuid, JSON_TOK_STRING_BUF),
	JSON_OBJ_DESCR_PRIM(struct gl_provision_config, bearer_token, JSON_TOK_STRING_BUF),
	JSON_OBJ_DESCR_PRIM(struct gl_provision_config, profile, JSON_TOK_STRING_BUF),
	JSON_OBJ_DESCR_PRIM(struct gl_provision_config, apn, JSON_TOK_STRING_BUF),
	JSON_OBJ_DESCR_PRIM(struct gl_provision_config, rat, JSON_TOK_STRING_BUF),
	JSON_OBJ_DESCR_PRIM(struct gl_provision_config, ca_pem, JSON_TOK_STRING),
};

static int uart_read_byte(uint8_t *out, int64_t deadline_ms)
{
	while (k_uptime_get() < deadline_ms) {
		if (atomic_get(&uart_rx_overflow)) return -EOVERFLOW;
		if (ring_buf_get(&uart_rx_ring, out, 1U) == 1U) return 0;
		k_sleep(K_MSEC(1));
	}
	return -ETIMEDOUT;
}

static void uart_rx_isr(const struct device *dev, void *ctx)
{
	ARG_UNUSED(ctx);
	if (!uart_irq_update(dev) || !uart_irq_rx_ready(dev)) return;
	uint8_t chunk[32];
	for (;;) {
		int n = uart_fifo_read(dev, chunk, sizeof(chunk));
		if (n <= 0) break;
		if (ring_buf_put(&uart_rx_ring, chunk, (uint32_t)n) != (uint32_t)n)
			atomic_set(&uart_rx_overflow, 1);
	}
}

static void uart_rx_flush(void)
{
	uint8_t discard[32];
	uart_irq_rx_disable(provision_uart);
	while (ring_buf_get(&uart_rx_ring, discard, sizeof(discard)) != 0) { }
	atomic_clear(&uart_rx_overflow);
	uart_irq_rx_enable(provision_uart);
	memset(discard, 0, sizeof(discard));
}

static void uart_reply(const char *reply)
{
	while (*reply != '\0') uart_poll_out(provision_uart, (unsigned char)*reply++);
}

#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_ONBOARDING)
/* Respond only to an explicit local provisioning request while LTE is stopped. */
static void reply_attestation(void)
{
	char attest[128] = {0};
	char cose[128] = {0};
	k_mutex_lock(&provision_lock, K_FOREVER);
	int count = -EBUSY;
	if (!busy && !provisioned.send_enabled) {
		count = nrf_modem_at_scanf("AT%ATTESTTOKEN", "%%ATTESTTOKEN: \"%127[^.].%127[^\"]\"",
					  attest, cose);
	}
	if (count == 2) {
		k_sched_lock();
		uart_reply("GLA1:");
		uart_reply(attest);
		uart_reply(".");
		uart_reply(cose);
		uart_reply("\r\n");
		k_sched_unlock();
	} else {
		uart_reply("GLA1:ERR\r\n");
	}
	memset(attest, 0, sizeof(attest));
	memset(cose, 0, sizeof(cose));
	k_mutex_unlock(&provision_lock);
}
#endif

static bool decode_ca_newlines(char *s, size_t *length)
{
	size_t r = 0, w = 0, n = *length;
	while (r < n) {
		if (s[r] == '\\') {
			if (r + 1U >= n) return false;
			char esc = s[r + 1U];
			if (esc == 'n') s[w++] = '\n';
			else if (esc == 'r') s[w++] = '\r';
			else return false;
			r += 2U;
		} else {
			s[w++] = s[r++];
		}
	}
	s[w] = '\0';
	*length = w;
	return true;
}

static int decode_and_apply(size_t len)
{
	memset(&rx_config, 0, sizeof(rx_config));
	if (len == 0U || len > sizeof(rx_payload)) return -EINVAL;
	int64_t fields = json_obj_parse((char *)rx_payload, len, provision_descr,
					ARRAY_SIZE(provision_descr), &rx_config);
	int err = -EINVAL;
	if (fields == ((1U << ARRAY_SIZE(provision_descr)) - 1U)) {
		uintptr_t frame_start = (uintptr_t)rx_payload;
		uintptr_t frame_end = frame_start + len;
		uintptr_t ca_start = (uintptr_t)rx_config.ca_pem;
		if (rx_config.ca_pem != NULL && ca_start >= frame_start && ca_start < frame_end) {
			size_t ca_capacity = (size_t)(frame_end - ca_start);
			rx_config.ca_len = strnlen(rx_config.ca_pem, ca_capacity);
			if (rx_config.ca_len < ca_capacity &&
			    decode_ca_newlines(rx_config.ca_pem, &rx_config.ca_len)) {
				err = gl_provision_apply(&rx_config);
			}
		}
	}
	memset(&rx_config, 0, sizeof(rx_config));
	return err;
}

static void provision_receiver(void *a, void *b, void *c)
{
	ARG_UNUSED(a); ARG_UNUSED(b); ARG_UNUSED(c);
	k_sem_take(&receiver_sem, K_FOREVER);
	while (true) {
		uint8_t magic[4];
		int first = uart_read_byte(&magic[0], k_uptime_get() + 1000);
		if (first != 0) {
			if (first == -EOVERFLOW) { uart_rx_flush(); uart_reply("GLP1:ERR\r\n"); }
			continue;
		}
		int64_t deadline = k_uptime_get() + 30000;
		bool got = true;
		for (size_t i = 1; i < sizeof(magic); i++) {
			if (uart_read_byte(&magic[i], deadline) != 0) { got = false; break; }
		}
		if (!got) { uart_rx_flush(); continue; }
		if (memcmp(magic, "GLS1", 4U) == 0) {
			uart_reply(gl_provision_start() == 0 ? "GLS1:OK\r\n" : "GLS1:ERR\r\n");
			continue;
		}
		if (memcmp(magic, "GLT1", 4U) == 0) {
			uart_reply(gl_provision_stop() == 0 ? "GLT1:OK\r\n" : "GLT1:ERR\r\n");
			continue;
		}
#if defined(CONFIG_GEOLOGKIT_NRF_CLOUD_ONBOARDING)
		if (memcmp(magic, "GLA1", 4U) == 0) {
			reply_attestation();
			continue;
		}
#endif
		if (memcmp(magic, "GLP1", 4U) != 0) continue;
		uint8_t sizebuf[4];
		for (size_t i = 0; i < sizeof(sizebuf); i++) {
			if (uart_read_byte(&sizebuf[i], deadline) != 0) { got = false; break; }
		}
		if (!got) { uart_rx_flush(); uart_reply("GLP1:ERR\r\n"); continue; }
		uint32_t len = ((uint32_t)sizebuf[0] << 24) | ((uint32_t)sizebuf[1] << 16) |
			       ((uint32_t)sizebuf[2] << 8) | sizebuf[3];
		if (len == 0U || len > sizeof(rx_payload)) {
			uart_reply("GLP1:ERR\r\n");
			continue;
		}
		for (uint32_t i = 0; i < len; i++) {
			if (uart_read_byte(&rx_payload[i], deadline) != 0) { got = false; break; }
		}
		int err = got ? decode_and_apply(len) : -ETIMEDOUT;
		memset(rx_payload, 0, len);
		if (err != 0) printk("GEOLOGKIT_PROVISION {\"status\":\"rejected\",\"code\":%d}\n", err);
		uart_reply(err == 0 ? "GLP1:OK\r\n" : "GLP1:ERR\r\n");
	}
}
K_THREAD_DEFINE(gl_provision_rx, 6144, provision_receiver, NULL, NULL, NULL, 8, 0, 0);

int gl_provision_receiver_start(void)
{
	if (!device_is_ready(provision_uart)) return -ENODEV;
	if (!atomic_cas(&receiver_started, 0, 1)) return -EALREADY;
	ring_buf_init(&uart_rx_ring, sizeof(uart_rx_storage), uart_rx_storage);
	int rc = uart_irq_callback_user_data_set(provision_uart, uart_rx_isr, NULL);
	if (rc != 0) { atomic_set(&receiver_started, 0); return rc; }
	uart_irq_rx_enable(provision_uart);
	#if defined(CONFIG_GEOLOGKIT_CREDENTIAL_VAULT) && CONFIG_GEOLOGKIT_CREDENTIAL_VAULT
	int restore_rc = vault_restore();
	if (restore_rc != 0 && restore_rc != -ENOENT)
		printk("GEOLOGKIT_PROVISION {\"status\":\"vault_restore\",\"code\":%d}\n", restore_rc);
	#endif
	#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY) && CONFIG_GEOLOGKIT_DEVICE_IDENTITY
	int identity_rc = identity_restore_active();
	if (identity_rc != 0 && identity_rc != -ENOENT)
		printk("GEOLOGKIT_IDENTITY {\"status\":\"restore_failed\",\"code\":%d}\n", identity_rc);
	#endif
	k_sem_give(&receiver_sem);
	return 0;
}

int gl_provision_identity_public_der(uint8_t *der, size_t capacity, size_t *length)
{
#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY) && CONFIG_GEOLOGKIT_DEVICE_IDENTITY
	if (!der || !length || capacity == 0U) return -EINVAL;
	k_mutex_lock(&provision_lock, K_FOREVER);
	if (!provisioned_valid || !provisioned.identity_pending || provisioned.identity_auth ||
	    provisioned.trial_only || !provisioned.sim_binding_valid || !identity_store_ready) {
		k_mutex_unlock(&provision_lock);
		return -EPERM;
	}
	struct gl_device_identity_snapshot stored;
	int rc = provisioned.identity_rebind_pending ?
		gl_identity_store_load_rebind(&identity_store, &stored) :
		gl_identity_store_load(&identity_store, &stored);
	if (!rc && (stored.state != GL_IDENTITY_STORE_PENDING ||
		    strcmp(stored.device_uuid, provisioned.device_uuid) != 0 ||
		    memcmp(stored.sim_digest, sim_digest, sizeof(sim_digest)) != 0 ||
		    stored.public_der_len == 0U)) rc = -EPERM;
	if (!rc && stored.public_der_len > capacity) rc = -EMSGSIZE;
	if (!rc) {
		memcpy(der, stored.public_der, stored.public_der_len);
		*length = stored.public_der_len;
	} else {
		memset(der, 0, capacity);
		*length = 0U;
	}
	memset(&stored, 0, sizeof(stored));
	k_mutex_unlock(&provision_lock);
	return rc;
#else
	ARG_UNUSED(der);
	ARG_UNUSED(capacity);
	ARG_UNUSED(length);
	return -ENOTSUP;
#endif
}

int gl_provision_identity_activate(void)
{
#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY) && CONFIG_GEOLOGKIT_DEVICE_IDENTITY
	k_mutex_lock(&provision_lock, K_FOREVER);
	if (!provisioned_valid || !provisioned.identity_pending ||
	    provisioned.identity_auth || !provisioned.send_enabled || provisioned.trial_only ||
	    !provisioned.sim_binding_valid || !identity_store_ready) {
		k_mutex_unlock(&provision_lock);
		return -EPERM;
	}
	int rc = provisioned.identity_rebind_pending ?
		gl_identity_store_activate_rebind(&identity_store, true, true,
						  provisioned.device_uuid, sim_digest) :
		gl_identity_store_activate(&identity_store, true, true,
					    provisioned.device_uuid, sim_digest);
	if (!rc) {
		provisioned.identity_pending = false;
		provisioned.identity_rebind_pending = false;
		provisioned.identity_auth = true;
		memset(provisioned.bearer_token, 0, sizeof(provisioned.bearer_token));
	}
	k_mutex_unlock(&provision_lock);
	return rc;
#else
	return -ENOTSUP;
#endif
}

static bool uuid_valid(const char *s)
{
	if (strnlen(s, GL_PROVISION_UUID_LEN + 1U) != GL_PROVISION_UUID_LEN) return false;
	for (size_t i = 0; i < GL_PROVISION_UUID_LEN; i++) {
		if (i == 8U || i == 13U || i == 18U || i == 23U) {
			if (s[i] != '-') return false;
		} else if (!((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f'))) {
			return false;
		}
	}
	return true;
}

int gl_provision_validate(const struct gl_provision_config *c)
{
	if (c == NULL || !uuid_valid(c->device_uuid)) return -EINVAL;
	if (strnlen(c->profile, sizeof(c->profile)) == sizeof(c->profile) ||
	    strnlen(c->apn, sizeof(c->apn)) == sizeof(c->apn) ||
	    strnlen(c->rat, sizeof(c->rat)) == sizeof(c->rat)) return -EINVAL;
	size_t token_len = strnlen(c->bearer_token, sizeof(c->bearer_token));
	if (token_len < 43U || token_len > GL_PROVISION_TOKEN_MAX) return -EINVAL;
	for (size_t i = 0; i < token_len; i++) {
		unsigned char ch = (unsigned char)c->bearer_token[i];
		if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
		      (ch >= '0' && ch <= '9') || strchr("._~+/=-", ch) != NULL)) return -EINVAL;
	}
	bool soracom = strcmp(c->profile, "soracom_air_jp") == 0 && strcmp(c->apn, "soracom.io") == 0;
	bool onomondo_trial = strcmp(c->profile, "onomondo_trial") == 0 && strcmp(c->apn, "onomondo") == 0;
	bool onomondo_production = strcmp(c->profile, "onomondo_production") == 0 && strcmp(c->apn, "onomondo") == 0;
	if ((!soracom && !onomondo_trial && !onomondo_production) || strcmp(c->rat, "lte-m") != 0) return -EPERM;
	if (c->ca_pem == NULL || c->ca_len < 64U || c->ca_len > GL_PROVISION_CA_MAX ||
	    c->ca_pem[c->ca_len] != '\0' ||
	    memchr(c->ca_pem, '\0', c->ca_len) != NULL ||
	    strstr(c->ca_pem, "-----BEGIN CERTIFICATE-----") == NULL ||
	    strstr(c->ca_pem, "-----END CERTIFICATE-----") == NULL) return -EINVAL;
	return 0;
}

int gl_provision_install_ca(const struct gl_provision_config *c)
{
	int err = gl_provision_validate(c);
	if (err != 0) return err;
	/* A pre-existing tag is never overwritten: this avoids destructive key-store changes. */
	bool exists = false;
	err = modem_key_mgmt_exists(GL_PROVISION_CA_SEC_TAG, MODEM_KEY_MGMT_CRED_TYPE_CA_CHAIN,
				   &exists);
	if (err != 0) return err;
	if (exists) {
		err = modem_key_mgmt_cmp(GL_PROVISION_CA_SEC_TAG, MODEM_KEY_MGMT_CRED_TYPE_CA_CHAIN,
					 c->ca_pem, c->ca_len);
		return err == 0 ? 0 : (err == 1 ? -EKEYREJECTED : err);
	}
	return modem_key_mgmt_write(GL_PROVISION_CA_SEC_TAG, MODEM_KEY_MGMT_CRED_TYPE_CA_CHAIN,
				    c->ca_pem, c->ca_len);
}

static int read_sim_digest(uint8_t digest[32])
{
	char sim[32] = {0};
	bool ready = nrf_modem_at_cmd(sim, sizeof(sim), "AT%%XSIM?") == 0 &&
		     strstr(sim, "%XSIM: 1") != NULL;
	memset(sim, 0, sizeof(sim));
	if (!ready) {
		int activate_err = lte_lc_func_mode_set(LTE_LC_FUNC_MODE_ACTIVATE_UICC);
		if (activate_err != 0) return activate_err;
		for (unsigned int i = 0; i < 20U; i++) {
			if (nrf_modem_at_cmd(sim, sizeof(sim), "AT%%XSIM?") == 0 &&
			    strstr(sim, "%XSIM: 1") != NULL) { ready = true; break; }
			memset(sim, 0, sizeof(sim));
			k_sleep(K_MSEC(250));
		}
		memset(sim, 0, sizeof(sim));
		if (!ready) return -ETIMEDOUT;
	}
	char response[96] = {0};
	int err = nrf_modem_at_cmd(response, sizeof(response), "AT%%XICCID");
	if (err != 0) { memset(response, 0, sizeof(response)); return err; }
	const char *p = strstr(response, "%XICCID:");
	if (p == NULL) { memset(response, 0, sizeof(response)); return -EBADMSG; }
	p += sizeof("%XICCID:") - 1U;
	while (*p == ' ' || *p == '\t') p++;
	char iccid[24] = {0};
	size_t n = 0;
	while ((*p >= '0' && *p <= '9') || (*p == 'F' && n >= 18U)) {
		if (n >= sizeof(iccid) - 1U) {
			memset(iccid, 0, sizeof(iccid));
			memset(response, 0, sizeof(response));
			return -EBADMSG;
		}
		iccid[n++] = *p++;
	}
	iccid[n] = '\0';
	if (n < 18U || n > 22U) {
		memset(iccid, 0, sizeof(iccid));
		memset(response, 0, sizeof(response));
		return -EBADMSG;
	}
	/* The minimal TF-M profile exposes entropy only. The SDK's software SHA-256
	 * computes this local SIM digest without requiring a secure partition change. */
	ocrypto_sha256(digest, (const uint8_t *)iccid, n);
	memset(iccid, 0, sizeof(iccid));
	memset(response, 0, sizeof(response));
	return 0;
}

int gl_provision_apply(const struct gl_provision_config *c)
{
	int err = gl_provision_validate(c);
	if (err != 0) return err;
	k_mutex_lock(&provision_lock, K_FOREVER);
	if (busy || provisioned_valid) { k_mutex_unlock(&provision_lock); return -EBUSY; }
	/* The modem disallows credential writes when RF functionality is active.
	 * Enter flight mode for this local provisioning operation; do not attach. */
	int pause_rc = gl_gnss_tracking_pause();
	err = lte_lc_func_mode_set(LTE_LC_FUNC_MODE_OFFLINE);
	if (err) printk("GEOLOGKIT_PROVISION {\"status\":\"offline_error\",\"code\":%d}\n", err);
	if (!err) {
		err = gl_provision_install_ca(c);
		if (err) printk("GEOLOGKIT_PROVISION {\"status\":\"ca_error\",\"code\":%d}\n", err);
	}
	uint8_t digest[32] = {0};
	/* read_sim_digest activates only the UICC when needed. */
	if (!err) {
		err = read_sim_digest(digest);
		if (err) printk("GEOLOGKIT_PROVISION {\"status\":\"sim_error\",\"code\":%d}\n", err);
	}
	bool identity_pending = false;
	bool identity_auth = false;
	bool identity_rebind_pending = false;
	bool discard_bearer = false;
	#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY) && CONFIG_GEOLOGKIT_DEVICE_IDENTITY
	if (!err && strcmp(c->profile, "onomondo_trial") != 0) {
		enum gl_provision_profile profile =
			strcmp(c->profile, "onomondo_production") == 0 ?
			GL_PROVISION_PROFILE_ONOMONDO_PRODUCTION : GL_PROVISION_PROFILE_SORACOM;
		int identity_rc = identity_store_open();
		if (!identity_rc) {
			identity_rc = gl_identity_store_begin_pending(&identity_store, c->device_uuid,
							      profile, c->apn, digest);
		}
		if (identity_rc == 0) {
			struct gl_device_identity_snapshot stored;
			memset(&stored, 0, sizeof(stored));
			identity_rc = gl_identity_store_load(&identity_store, &stored);
			if (!identity_rc && (stored.state != GL_IDENTITY_STORE_PENDING ||
				    strcmp(stored.device_uuid, c->device_uuid) != 0 ||
				    stored.profile != profile || strcmp(stored.apn, c->apn) != 0 ||
				    memcmp(stored.sim_digest, digest, sizeof(digest)) != 0)) {
				identity_rc = -EPERM;
			}
			bool key_exists = false;
			if (!identity_rc) {
				identity_rc = modem_key_mgmt_exists(GL_DEVICE_IDENTITY_SEC_TAG,
								 MODEM_KEY_MGMT_CRED_TYPE_PRIVATE_CERT,
								 &key_exists);
			}
			if (!identity_rc && stored.public_der_len != 0U) {
				/* A saved candidate is authoritative. Require its modem private key to
				 * still exist; never regenerate or replace a key during a retry. */
				if (!key_exists) identity_rc = -ENOENT;
			} else if (!identity_rc && key_exists) {
				/* KEYGEN may have completed just before power loss, while storing the
				 * public artifact did not. We cannot prove which key this is, so fail
				 * closed rather than risk changing the backend identity. */
				identity_rc = -EKEYREJECTED;
			} else if (!identity_rc) {
				uint8_t public_der[GL_DEVICE_IDENTITY_PUBLIC_DER_MAX] = {0};
				size_t public_der_len = 0U;
				identity_rc = gl_device_identity_keygen_public_der(public_der,
									   sizeof(public_der),
									   &public_der_len);
				if (!identity_rc)
					identity_rc = gl_identity_store_store_public_der(&identity_store,
											 public_der,
											 public_der_len);
				memset(public_der, 0, sizeof(public_der));
			}
			if (!identity_rc) identity_pending = true;
			memset(&stored, 0, sizeof(stored));
		} else if (identity_rc == -EALREADY) {
			struct gl_device_identity_snapshot stored;
			int load_rc = gl_identity_store_load(&identity_store, &stored);
			if (!load_rc && stored.state == GL_IDENTITY_STORE_ACTIVE &&
			    strcmp(stored.device_uuid, c->device_uuid) == 0 &&
			    stored.profile == profile && strcmp(stored.apn, c->apn) == 0 &&
			    memcmp(stored.sim_digest, digest, sizeof(digest)) == 0) {
				bool key_exists = false;
				int key_rc = modem_key_mgmt_exists(GL_DEVICE_IDENTITY_SEC_TAG,
							   MODEM_KEY_MGMT_CRED_TYPE_PRIVATE_CERT,
							   &key_exists);
				if (!key_rc && key_exists) {
					identity_auth = true;
					discard_bearer = true;
				} else if (key_rc) {
					identity_rc = key_rc;
				}
			}
			memset(&stored, 0, sizeof(stored));
			if (load_rc) identity_rc = load_rc;
		} else if (identity_rc == -EPERM) {
			struct gl_device_identity_snapshot stored;
			int load_rc = gl_identity_store_load(&identity_store, &stored);
			if (!load_rc && stored.state == GL_IDENTITY_STORE_ACTIVE &&
			    strcmp(stored.device_uuid, c->device_uuid) == 0) {
				identity_rc = gl_identity_store_begin_rebind(&identity_store,
								     c->device_uuid, profile, c->apn, digest);
				if (!identity_rc) {
					bool key_exists = false;
					int key_rc = modem_key_mgmt_exists(GL_DEVICE_IDENTITY_SEC_TAG,
								   MODEM_KEY_MGMT_CRED_TYPE_PRIVATE_CERT,
								   &key_exists);
					if (key_rc) identity_rc = key_rc;
					else if (!key_exists) identity_rc = -ENOENT;
					else {
						identity_pending = true;
						identity_rebind_pending = true;
					}
				}
			}
			memset(&stored, 0, sizeof(stored));
			if (load_rc) identity_rc = load_rc;
		}
		if (identity_rc) {
			printk("GEOLOGKIT_IDENTITY {\"status\":\"prepare_failed\",\"code\":%d}\n", identity_rc);
			/* A production profile must not silently fall back to bearer-only
			 * provisioning after identity state became ambiguous. */
			err = identity_rc;
		}
	}
	#endif
	int gnss_rc = lte_lc_func_mode_set(LTE_LC_FUNC_MODE_ACTIVATE_GNSS);
	if (gnss_rc) {
		printk("GEOLOGKIT_PROVISION {\"status\":\"gnss_restore_error\",\"code\":%d}\n", gnss_rc);
		if (!err) err = gnss_rc;
	}
	if (!gnss_rc && pause_rc != -EINVAL) {
		int resume_rc = gl_gnss_tracking_resume();
		if (resume_rc) printk("GEOLOGKIT_PROVISION {\"status\":\"gnss_resume_error\",\"code\":%d}\n", resume_rc);
	}
	if (err == 0) {
		memset(&provisioned, 0, sizeof(provisioned));
		strcpy(provisioned.device_uuid, c->device_uuid);
		if (!discard_bearer) strcpy(provisioned.bearer_token, c->bearer_token);
		strcpy(provisioned.apn, c->apn);
	strcpy(provisioned.rat, c->rat);
		provisioned.profile = strcmp(c->profile, "onomondo_trial") == 0 ?
			GL_PROVISION_PROFILE_ONOMONDO_TRIAL :
			(strcmp(c->profile, "onomondo_production") == 0 ?
			 GL_PROVISION_PROFILE_ONOMONDO_PRODUCTION : GL_PROVISION_PROFILE_SORACOM);
		provisioned.trial_only = provisioned.profile == GL_PROVISION_PROFILE_ONOMONDO_TRIAL;
		provisioned.trial_budget_ms = provisioned.trial_only ? GL_ONOMONDO_TRIAL_BUDGET_MS : 0U;
		provisioned.ca_sec_tag = GL_PROVISION_CA_SEC_TAG;
		provisioned.sim_binding_valid = true;
		provisioned.identity_auth = identity_auth;
		provisioned.identity_pending = identity_pending;
		provisioned.identity_rebind_pending = identity_rebind_pending;
		memcpy(sim_digest, digest, sizeof(sim_digest));
		provisioned_valid = true;
		#if defined(CONFIG_GEOLOGKIT_CREDENTIAL_VAULT) && CONFIG_GEOLOGKIT_CREDENTIAL_VAULT
		err = vault_write(false);
		if (err != 0) {
			printk("GEOLOGKIT_PROVISION {\"status\":\"vault_error\",\"code\":%d}\n", err);
			memset(&provisioned, 0, sizeof(provisioned));
			memset(sim_digest, 0, sizeof(sim_digest));
			provisioned_valid = false;
		}
		#endif
		trial_expired = false;
	}
	memset(digest, 0, sizeof(digest));
	k_mutex_unlock(&provision_lock);
	return err;
}

int gl_provision_start(void)
{
	k_mutex_lock(&provision_lock, K_FOREVER);
	if (!provisioned_valid || busy || trial_expired) { k_mutex_unlock(&provision_lock); return -EPERM; }
	if (provisioned.send_enabled) { k_mutex_unlock(&provision_lock); return -EALREADY; }
	#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY) && CONFIG_GEOLOGKIT_DEVICE_IDENTITY
	if (provisioned.identity_auth) {
		int identity_rc = gl_identity_store_start(&identity_store, true);
		if (identity_rc) { k_mutex_unlock(&provision_lock); return identity_rc; }
	}
	#endif
	if (provisioned.trial_only) {
		uint8_t id[16];
		sys_rand_get(id, sizeof(id));
		id[6] = (id[6] & 0x0fU) | 0x40U;
		id[8] = (id[8] & 0x3fU) | 0x80U;
		snprintk(provisioned.test_run_id, sizeof(provisioned.test_run_id),
			"%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
			id[0], id[1], id[2], id[3], id[4], id[5], id[6], id[7],
			id[8], id[9], id[10], id[11], id[12], id[13], id[14], id[15]);
		memset(id, 0, sizeof(id));
		provisioned.trial_deadline_ms = k_uptime_get() + GL_ONOMONDO_TRIAL_BUDGET_MS;
	}
	provisioned.send_enabled = true;
	#if defined(CONFIG_GEOLOGKIT_CREDENTIAL_VAULT) && CONFIG_GEOLOGKIT_CREDENTIAL_VAULT
	int rc = vault_write(true);
	if (rc != 0) {
		printk("GEOLOGKIT_PROVISION {\"status\":\"vault_error\",\"code\":%d}\n", rc);
		provisioned.send_enabled = false;
		k_mutex_unlock(&provision_lock);
		return rc;
	}
	#endif
	k_mutex_unlock(&provision_lock);
	return 0;
}

int gl_provision_stop(void)
{
	k_mutex_lock(&provision_lock, K_FOREVER);
	bool keep_identity = provisioned_valid && provisioned.identity_auth;
	provisioned.send_enabled = false;
	int rc = 0;
	#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY) && CONFIG_GEOLOGKIT_DEVICE_IDENTITY
	if (identity_store_ready) {
		rc = gl_identity_store_stop(&identity_store);
		if (rc) {
			printk("GEOLOGKIT_IDENTITY {\"status\":\"stop_persist_failed\",\"code\":%d}\n", rc);
			/* Best effort fail-closed fallback; never delete the modem key. */
			int clear_rc = gl_identity_store_clear(&identity_store);
			if (!clear_rc) rc = 0;
		}
	}
	#endif
	#if defined(CONFIG_GEOLOGKIT_CREDENTIAL_VAULT) && CONFIG_GEOLOGKIT_CREDENTIAL_VAULT
	if (provisioned_valid && !keep_identity) {
		rc = vault_write(false);
		if (rc != 0) printk("GEOLOGKIT_PROVISION {\"status\":\"vault_error\",\"code\":%d}\n", rc);
		if (rc != 0 && vault_fs_init() == 0) {
			/* If we cannot persist disabled state, remove the old auto-START record. */
			int delete_rc = nvs_delete(&credential_fs, VAULT_RECORD_ID);
			if (delete_rc == 0 || delete_rc == -ENOENT) rc = 0;
		}
	}
	#endif
	trial_expired = false;
	if (keep_identity) {
		/* Preserve only the modem identity and non-secret binding for START-only. */
		memset(provisioned.bearer_token, 0, sizeof(provisioned.bearer_token));
		provisioned.identity_pending = false;
		provisioned.trial_only = false;
		provisioned.test_run_id[0] = '\0';
		provisioned.trial_deadline_ms = 0;
	} else {
		provisioned_valid = false;
		memset(&provisioned, 0, sizeof(provisioned));
		memset(sim_digest, 0, sizeof(sim_digest));
	}
	k_mutex_unlock(&provision_lock);
	return rc;
}

void gl_provision_set_busy(bool value)
{
	k_mutex_lock(&provision_lock, K_FOREVER);
	busy = value;
	k_mutex_unlock(&provision_lock);
}

int gl_provision_snapshot(struct gl_provision_snapshot *out)
{
	if (out == NULL) return -EINVAL;
	k_mutex_lock(&provision_lock, K_FOREVER);
	if (!provisioned_valid || !provisioned.send_enabled || !provisioned.sim_binding_valid ||
	    (provisioned.trial_only && k_uptime_get() >= provisioned.trial_deadline_ms)) {
		if (provisioned.trial_only && k_uptime_get() >= provisioned.trial_deadline_ms)
			trial_expired = true;
		provisioned.send_enabled = false;
		memset(out, 0, sizeof(*out));
		k_mutex_unlock(&provision_lock);
		return -EPERM;
	}
	*out = provisioned;
	k_mutex_unlock(&provision_lock);
	return 0;
}

int gl_provision_verify_current_sim(void)
{
	uint8_t digest[32] = {0};
	int err = read_sim_digest_retry(digest);
	k_mutex_lock(&provision_lock, K_FOREVER);
	if (err != 0) {
		/* UICC/AT read failures are transient after reboot or SIM wake. Keep the
		 * authenticated binding intact and let the caller retry after a delay. */
		err = -EAGAIN;
	} else if (!provisioned_valid || !provisioned.sim_binding_valid ||
		   memcmp(digest, sim_digest, sizeof(sim_digest)) != 0) {
		err = -EPERM;
		provisioned.send_enabled = false;
		provisioned.sim_binding_valid = false;
	}
	k_mutex_unlock(&provision_lock);
	memset(digest, 0, sizeof(digest));
	return err;
}

bool gl_provision_is_started(void)
{
	k_mutex_lock(&provision_lock, K_FOREVER);
	bool started = provisioned_valid && provisioned.send_enabled && provisioned.sim_binding_valid;
	if (started && provisioned.trial_only && k_uptime_get() >= provisioned.trial_deadline_ms) {
		provisioned.send_enabled = false;
		trial_expired = true;
		started = false;
	}
	k_mutex_unlock(&provision_lock);
	return started;
}
