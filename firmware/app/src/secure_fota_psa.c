#include "secure_fota_psa.h"

#include <psa/crypto.h>
#include <string.h>

bool gl_fota_psa_verify_p256(const uint8_t public_xy[64],
			     const uint8_t *message, size_t message_len,
			     const uint8_t signature_rs[64], void *context)
{
	(void)context;
	if (public_xy == NULL || message == NULL || signature_rs == NULL || message_len == 0u) {
		return false;
	}
	uint8_t key_nonzero = 0u;
	for (size_t i = 0; i < 64u; ++i) {
		key_nonzero |= public_xy[i];
	}
	if (key_nonzero == 0u || psa_crypto_init() != PSA_SUCCESS) {
		return false;
	}
	psa_key_attributes_t attributes = PSA_KEY_ATTRIBUTES_INIT;
	psa_set_key_type(&attributes, PSA_KEY_TYPE_ECC_PUBLIC_KEY(PSA_ECC_FAMILY_SECP_R1));
	psa_set_key_bits(&attributes, 256u);
	psa_set_key_usage_flags(&attributes, PSA_KEY_USAGE_VERIFY_MESSAGE);
	psa_set_key_algorithm(&attributes, PSA_ALG_ECDSA(PSA_ALG_SHA_256));
	psa_key_id_t key = 0;
	/* PSA encodes a Weierstrass public point as SEC1 uncompressed 0x04 || X || Y.
	 * The signed manifest configuration intentionally stores only X || Y. */
	uint8_t sec1_public[65];
	sec1_public[0] = 0x04u;
	memcpy(sec1_public + 1u, public_xy, 64u);
	psa_status_t status = psa_import_key(&attributes, sec1_public, sizeof(sec1_public), &key);
	memset(sec1_public, 0, sizeof(sec1_public));
	psa_reset_key_attributes(&attributes);
	if (status != PSA_SUCCESS) {
		return false;
	}
	status = psa_verify_message(key, PSA_ALG_ECDSA(PSA_ALG_SHA_256), message,
				    message_len, signature_rs, 64u);
	psa_destroy_key(key);
	return status == PSA_SUCCESS;
}
