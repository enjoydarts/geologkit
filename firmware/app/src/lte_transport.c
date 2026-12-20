#include "lte_transport.h"
#include "lte_http_parser.h"
#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY)
#include "device_identity_http.h"
#endif

#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>

#include <zephyr/kernel.h>
#include <zephyr/net/socket.h>
#include <zephyr/net/tls_credentials.h>
#include <zephyr/sys/printk.h>
#include <modem/lte_lc.h>
#include <modem/modem_info.h>
#include <nrf_modem_at.h>

#define API_HOST GL_LTE_API_HOST
#define API_PORT "443"
#define API_PATH_PREFIX "/v1/devices/"
#define MIN_BUDGET_MS 1000U
#define MAX_BUDGET_MS 300000U

K_SEM_DEFINE(registration_sem, 0, 1);
K_MUTEX_DEFINE(transport_mutex);
static int registration_result;
static enum lte_lc_nw_reg_status registration_status;

static void registration_event(const struct lte_lc_evt *evt)
{
	if (evt->type != LTE_LC_EVT_NW_REG_STATUS) return;
	switch (evt->nw_reg_status) {
	case LTE_LC_NW_REG_REGISTERED_HOME:
	case LTE_LC_NW_REG_REGISTERED_ROAMING:
		registration_status = evt->nw_reg_status;
		registration_result = 0;
		k_sem_give(&registration_sem);
		break;
	case LTE_LC_NW_REG_REGISTRATION_DENIED:
		registration_status = evt->nw_reg_status;
		registration_result = -EACCES;
		k_sem_give(&registration_sem);
		break;
	default:
		break;
	}
}

static enum gl_lte_registration map_registration(enum lte_lc_nw_reg_status status)
{
	switch (status) {
	case LTE_LC_NW_REG_REGISTERED_HOME: return GL_LTE_REGISTRATION_HOME;
	case LTE_LC_NW_REG_REGISTERED_ROAMING: return GL_LTE_REGISTRATION_ROAMING;
	case LTE_LC_NW_REG_REGISTRATION_DENIED: return GL_LTE_REGISTRATION_DENIED;
	default: return GL_LTE_REGISTRATION_UNKNOWN;
	}
}

static bool valid_uuid(const char *s)
{
	if (!s || strlen(s) != GL_LTE_UUID_MAX) return false;
	for (size_t i = 0; i < GL_LTE_UUID_MAX; ++i) {
		if ((i == 8 || i == 13 || i == 18 || i == 23) ? s[i] != '-' :
		    !((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f') ||
		      (s[i] >= 'A' && s[i] <= 'F'))) return false;
	}
	char version = s[14], variant = s[19];
	return (version >= '1' && version <= '8') &&
	       (variant == '8' || variant == '9' || variant == 'a' || variant == 'A' ||
		variant == 'b' || variant == 'B');
}

static bool valid_token(const char *s)
{
	if (!s) return false;
	size_t n = strlen(s);
	if (n < 43 || n > GL_LTE_TOKEN_MAX) return false;
	for (size_t i = 0; i < n; ++i) {
		unsigned char c = (unsigned char)s[i];
		/* Bearer credentials must not inject HTTP headers. */
		if (c <= 0x20 || c >= 0x7f) return false;
	}
	return true;
}

static bool system_mode_supports(enum lte_lc_system_mode mode,
				enum gl_lte_profile profile, bool gnss)
{
	bool ltem = mode == LTE_LC_SYSTEM_MODE_LTEM || mode == LTE_LC_SYSTEM_MODE_LTEM_GPS ||
		mode == LTE_LC_SYSTEM_MODE_LTEM_NBIOT || mode == LTE_LC_SYSTEM_MODE_LTEM_NBIOT_GPS;
	bool nbiot = mode == LTE_LC_SYSTEM_MODE_NBIOT || mode == LTE_LC_SYSTEM_MODE_NBIOT_GPS ||
		mode == LTE_LC_SYSTEM_MODE_LTEM_NBIOT || mode == LTE_LC_SYSTEM_MODE_LTEM_NBIOT_GPS;
	bool gps = mode == LTE_LC_SYSTEM_MODE_GPS || mode == LTE_LC_SYSTEM_MODE_LTEM_GPS ||
		mode == LTE_LC_SYSTEM_MODE_NBIOT_GPS || mode == LTE_LC_SYSTEM_MODE_LTEM_NBIOT_GPS;
	return (profile == GL_LTE_PROFILE_LTEM ? ltem : nbiot) && (!gnss || gps);
}

static int send_all(int fd, const char *buf, size_t len, int64_t deadline)
{
	while (len) {
		int32_t remain = (int32_t)(deadline - k_uptime_get());
		if (remain <= 0) return -ETIMEDOUT;
		struct timeval timeout = { .tv_sec = remain / 1000, .tv_usec = (remain % 1000) * 1000 };
		if (zsock_setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout)) < 0) return -errno;
		ssize_t n = zsock_send(fd, buf, len, 0);
		if (n < 0) return -errno;
		if (!n) return -EPIPE;
		buf += n;
		len -= (size_t)n;
	}
	return 0;
}


static int receive_response(int fd, struct gl_lte_response *response, int64_t deadline)
{
	size_t used = 0;
	bool complete = false;
	while (used < GL_LTE_MAX_RESPONSE_BYTES) {
		int32_t remain = (int32_t)(deadline - k_uptime_get());
		if (remain <= 0) return -ETIMEDOUT;
		struct timeval timeout = { .tv_sec = remain / 1000, .tv_usec = (remain % 1000) * 1000 };
		(void)zsock_setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
		ssize_t n = zsock_recv(fd, response->body + used, GL_LTE_MAX_RESPONSE_BYTES - used, 0);
		if (n == 0) {
			struct gl_lte_http_metadata metadata;
			int parse_err = gl_lte_http_parse(response->body, used, sizeof(response->body), &metadata);
			return parse_err == -EAGAIN ? -EBADMSG : parse_err;
		}
		if (n < 0) return -errno;
		used += (size_t)n;
		struct gl_lte_http_metadata metadata;
		int parse_err = gl_lte_http_parse(response->body, used, sizeof(response->body), &metadata);
		if (parse_err == -EAGAIN) continue;
		if (parse_err) return parse_err;
		response->http_status = metadata.status;
		response->retry_after_s = metadata.retry_after_s;
		response->body_len = metadata.body_len;
		complete = true;
		break;
	}
	return complete ? 0 : -EMSGSIZE;
}

int gl_lte_transport_post(const struct gl_lte_request *request,
			  struct gl_lte_response *response)
{
	if (!request || !response || !valid_uuid(request->device_uuid) ||
	    (!request->identity_auth && !valid_token(request->bearer_token)) || request->ca_sec_tag < 0 ||
	    !request->batch_json || !request->batch_len ||
	    request->batch_len > GL_LTE_MAX_BATCH_BYTES ||
	    request->operation_budget_ms < MIN_BUDGET_MS ||
	    request->operation_budget_ms > MAX_BUDGET_MS ||
	    (request->profile != GL_LTE_PROFILE_LTEM && request->profile != GL_LTE_PROFILE_NBIOT)) return -EINVAL;
	const char *api_suffix;
	switch (request->api_path) {
	case GL_LTE_API_TELEMETRY: api_suffix = "telemetry"; break;
	case GL_LTE_API_CLOUD_BUDGET: api_suffix = "cloud-budget"; break;
	case GL_LTE_API_CLOUD_ATTEMPT: api_suffix = "cloud-budget/attempts"; break;
	case GL_LTE_API_LED_CONFIG: api_suffix = "led-config"; break;
	case GL_LTE_API_LED_ACK: api_suffix = "led-config-ack"; break;
	case GL_LTE_API_IDENTITY: api_suffix = "identity"; break;
	case GL_LTE_API_DEVICE_CONFIG: api_suffix = "config"; break;
	case GL_LTE_API_DEVICE_CONFIG_ACK: api_suffix = "config-ack"; break;
	case GL_LTE_API_FOTA_OFFER: api_suffix = "firmware-offer"; break;
	default: return -EINVAL;
	}
	if (request->identity_auth && request->api_path == GL_LTE_API_IDENTITY) return -EPERM;
#if !defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY)
	if (request->identity_auth) return -ENOTSUP;
#endif
	memset(response, 0, sizeof(*response));
	int64_t deadline = k_uptime_get() + request->operation_budget_ms;
	int err = k_mutex_lock(&transport_mutex, K_NO_WAIT);
	if (err) {
		response->stage = GL_LTE_STAGE_SYSTEM_MODE;
		response->stage_error = -EBUSY;
		return -EBUSY;
	}
	response->stage = GL_LTE_STAGE_SYSTEM_MODE;
	printk("GEOLOGKIT_LTE {\"status\":\"system_mode\"}\n");
	/* Preserve combined LTE+GNSS modes; never silently switch to LTE-only. */
	enum lte_lc_system_mode current_mode;
	err = lte_lc_system_mode_get(&current_mode, NULL);
	if (err) goto unlock;
	if (!system_mode_supports(current_mode, request->profile, request->keep_gnss_active)) {
		if (!request->allow_network_attach) { err = -EINVAL; goto unlock; }
		enum lte_lc_nw_reg_status current_status;
		err = lte_lc_nw_reg_status_get(&current_status);
		if (err) goto unlock;
		if (current_status == LTE_LC_NW_REG_REGISTERED_HOME ||
		    current_status == LTE_LC_NW_REG_REGISTERED_ROAMING ||
		    current_status == LTE_LC_NW_REG_SEARCHING ||
		    current_status == LTE_LC_NW_REG_RX_ONLY_REGISTERED_HOME ||
		    current_status == LTE_LC_NW_REG_RX_ONLY_REGISTERED_ROAMING ||
		    current_status == LTE_LC_NW_REG_RX_ONLY_SEARCHING) {
			err = -EBUSY;
			goto unlock;
		}
		enum lte_lc_func_mode func_mode;
		err = lte_lc_func_mode_get(&func_mode);
		if (err) goto unlock;
		if (func_mode != LTE_LC_FUNC_MODE_OFFLINE && func_mode != LTE_LC_FUNC_MODE_POWER_OFF) {
			err = -EBUSY;
			goto unlock;
		}
		enum lte_lc_system_mode mode;
		if (request->profile == GL_LTE_PROFILE_LTEM) {
			mode = request->keep_gnss_active ? LTE_LC_SYSTEM_MODE_LTEM_GPS : LTE_LC_SYSTEM_MODE_LTEM;
		} else {
			mode = request->keep_gnss_active ? LTE_LC_SYSTEM_MODE_NBIOT_GPS : LTE_LC_SYSTEM_MODE_NBIOT;
		}
		err = lte_lc_system_mode_set(mode, LTE_LC_SYSTEM_MODE_PREFER_AUTO);
		if (err) goto unlock;
	}
	/* Match the requested radio profile only when the caller authorized attach. */
	if (request->allow_network_attach) {
		response->stage = GL_LTE_STAGE_ATTACH;
		printk("GEOLOGKIT_LTE {\"status\":\"attach_check\"}\n");
		registration_result = -ETIMEDOUT;
		registration_status = LTE_LC_NW_REG_NOT_REGISTERED;
		err = lte_lc_nw_reg_status_get(&registration_status);
		if (err) goto unlock;
		if (registration_status != LTE_LC_NW_REG_REGISTERED_HOME &&
		    registration_status != LTE_LC_NW_REG_REGISTERED_ROAMING) {
			k_sem_reset(&registration_sem);
			int64_t attach_start_ms = k_uptime_get();
			printk("GEOLOGKIT_LTE {\"status\":\"attach_start\"}\n");
			err = lte_lc_connect_async(registration_event);
			if (err) {
				response->attach_duration_ms = (uint32_t)(k_uptime_get() - attach_start_ms);
				goto unlock;
			}
			int32_t remain = (int32_t)(deadline - k_uptime_get());
			if (remain <= 0 || k_sem_take(&registration_sem, K_MSEC(remain)) != 0) {
				response->attach_duration_ms = (uint32_t)(k_uptime_get() - attach_start_ms);
				(void)lte_lc_nw_reg_status_get(&registration_status);
				response->registration = map_registration(registration_status);
				(void)lte_lc_deregister_handler(registration_event);
				(void)lte_lc_func_mode_set(LTE_LC_FUNC_MODE_DEACTIVATE_LTE);
				err = -ETIMEDOUT;
				goto unlock;
			}
			response->attach_duration_ms = (uint32_t)(k_uptime_get() - attach_start_ms);
			(void)lte_lc_deregister_handler(registration_event);
		}
		response->registration = map_registration(registration_status);
		if (registration_result) {
			(void)lte_lc_func_mode_set(LTE_LC_FUNC_MODE_DEACTIVATE_LTE);
			err = registration_result;
			goto unlock;
		}
	} else {
		response->stage = GL_LTE_STAGE_ATTACH;
		enum lte_lc_nw_reg_status status;
		err = lte_lc_nw_reg_status_get(&status);
		if (err) goto unlock;
		response->registration = map_registration(status);
		if (status != LTE_LC_NW_REG_REGISTERED_HOME && status != LTE_LC_NW_REG_REGISTERED_ROAMING) {
			err = -ENETDOWN;
			goto unlock;
		}
	}
	enum lte_lc_lte_mode serving_mode;
	if (lte_lc_lte_mode_get(&serving_mode) == 0) {
		if (serving_mode == LTE_LC_LTE_MODE_LTEM) response->serving_rat = GL_LTE_RAT_LTEM;
		else if (serving_mode == LTE_LC_LTE_MODE_NBIOT) response->serving_rat = GL_LTE_RAT_NBIOT;
	}
	/* Read only the serving network and signal quality while LTE is registered.
	 * These commands do not enable extra modem activity or expose SIM IDs. */
	if (request->api_path == GL_LTE_API_TELEMETRY && request->allow_network_attach) {
		int rsrp, rsrq, snr;
		if (nrf_modem_at_scanf("AT%XMONITOR", "%%XMONITOR: %*u,%*[^,],%*[^,],\"%6[0-9]\"", response->serving_plmn) != 1 ||
		    strlen(response->serving_plmn) < 5) response->serving_plmn[0] = '\0';
		if (nrf_modem_at_scanf("AT+CESQ", "+CESQ: %*d,%*d,%*d,%*d,%d,%d", &rsrq, &rsrp) == 2) {
			if (rsrp >= -17 && rsrp <= 97) {
				response->rsrp_dbm = RSRP_IDX_TO_DBM(rsrp);
				response->has_rsrp = true;
			}
			if (rsrq >= -30 && rsrq <= 46) {
				response->rsrq_db = RSRQ_IDX_TO_DB(rsrq);
				response->has_rsrq = true;
			}
		}
		if (nrf_modem_at_scanf("AT%XSNRSQ?", "%%XSNRSQ: %d,%*d,%*d", &snr) == 1 && snr >= 0 && snr <= 49) {
			response->snr_db = SNR_IDX_TO_DB(snr);
			response->has_snr = true;
		}
	}
#if defined(CONFIG_LTE_LC_CONN_EVAL_MODULE)
	struct lte_lc_conn_eval_params cell;
	if (lte_lc_conn_eval_params_get(&cell) == 0 && cell.mcc >= 100 && cell.mcc <= 999 &&
	    cell.mnc >= 0 && cell.mnc <= 999) {
		response->serving_mcc = cell.mcc;
		response->serving_mnc = cell.mnc;
		response->serving_plmn_valid = true;
	}
#endif
	int remain = (int)(deadline - k_uptime_get());
	if (remain <= 0) { err = -ETIMEDOUT; goto unlock; }
	response->stage = GL_LTE_STAGE_DNS;
	printk("GEOLOGKIT_LTE {\"status\":\"dns\"}\n");
	struct addrinfo hints = { .ai_family = AF_INET, .ai_socktype = SOCK_STREAM };
	struct addrinfo *result = NULL;
	err = zsock_getaddrinfo(API_HOST, API_PORT, &hints, &result);
	if (err || !result) { err = -EHOSTUNREACH; goto unlock; }
	remain = (int)(deadline - k_uptime_get());
	if (remain <= 0) { zsock_freeaddrinfo(result); err = -ETIMEDOUT; goto unlock; }
	response->stage = GL_LTE_STAGE_SOCKET;
	printk("GEOLOGKIT_LTE {\"status\":\"socket\"}\n");
	int fd = zsock_socket(result->ai_family, result->ai_socktype, IPPROTO_TLS_1_2);
	if (fd < 0) { err = -errno; zsock_freeaddrinfo(result); goto unlock; }
	response->stage = GL_LTE_STAGE_TLS_SETUP;
	int verify = TLS_PEER_VERIFY_REQUIRED;
	sec_tag_t sec_tag = (sec_tag_t)request->ca_sec_tag;
	struct timeval timeout = { .tv_sec = remain / 1000, .tv_usec = (remain % 1000) * 1000 };
	if (zsock_setsockopt(fd, SOL_TLS, TLS_PEER_VERIFY, &verify, sizeof(verify)) < 0 ||
	    zsock_setsockopt(fd, SOL_TLS, TLS_SEC_TAG_LIST, &sec_tag, sizeof(sec_tag)) < 0 ||
	    zsock_setsockopt(fd, SOL_TLS, TLS_HOSTNAME, API_HOST, sizeof(API_HOST) - 1) < 0 ||
	    zsock_setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)) < 0 ||
	    zsock_setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout)) < 0) {
		err = -errno; goto done;
	}
	response->stage = GL_LTE_STAGE_TLS_CONNECT;
	printk("GEOLOGKIT_LTE {\"status\":\"tls_connect\"}\n");
	if (zsock_connect(fd, result->ai_addr, result->ai_addrlen) < 0) { err = -errno; goto done; }
	if (k_uptime_get() >= deadline) { err = -ETIMEDOUT; goto done; }
	const char *authorization = request->bearer_token;
#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY)
	char identity_token[GL_DEVICE_IDENTITY_JWT_MAX + 1] = {0};
	if (request->identity_auth) {
		err = gl_device_identity_http_token(request->device_uuid, api_suffix, "POST",
			request->batch_json, request->batch_len, identity_token);
		/* LTE network time can arrive after attach, particularly after a cold boot. */
		if (err == -ETIME) err = -EAGAIN;
		if (err) { memset(identity_token, 0, sizeof(identity_token)); goto done; }
		authorization = identity_token;
	}
	char headers[1536];
#else
	char headers[1024];
#endif
	int hlen = snprintf(headers, sizeof(headers),
		"POST " API_PATH_PREFIX "%s/%s HTTP/1.1\r\n"
		"Host: " API_HOST "\r\nAuthorization: Bearer %s\r\n"
		"Content-Type: application/json\r\nAccept: application/json\r\n"
		"Content-Length: %u\r\nConnection: close\r\n\r\n",
		request->device_uuid, api_suffix, authorization, (unsigned int)request->batch_len);
#if defined(CONFIG_GEOLOGKIT_DEVICE_IDENTITY)
	memset(identity_token, 0, sizeof(identity_token));
#endif
	if (hlen < 0 || (size_t)hlen >= sizeof(headers)) {
		memset(headers, 0, sizeof(headers));
		err = -E2BIG;
		goto done;
	}
	response->stage = GL_LTE_STAGE_HTTP_SEND;
	printk("GEOLOGKIT_LTE {\"status\":\"http_send\"}\n");
	err = send_all(fd, headers, (size_t)hlen, deadline);
	memset(headers, 0, sizeof(headers));
	if (!err) err = send_all(fd, request->batch_json, request->batch_len, deadline);
	if (!err) {
		response->stage = GL_LTE_STAGE_HTTP_RESPONSE;
		printk("GEOLOGKIT_LTE {\"status\":\"http_response\"}\n");
		err = receive_response(fd, response, deadline);
	}
done:
	zsock_close(fd);
	zsock_freeaddrinfo(result);
	if (k_uptime_get() >= deadline && !err) err = -ETIMEDOUT;
	unlock:
	if (err) response->stage_error = err;
	else response->stage = GL_LTE_STAGE_COMPLETE;
	k_mutex_unlock(&transport_mutex);
	return err;
}
