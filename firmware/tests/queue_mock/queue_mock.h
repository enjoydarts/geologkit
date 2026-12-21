#ifndef GEOLOGKIT_QUEUE_MOCK_H
#define GEOLOGKIT_QUEUE_MOCK_H

#include <stdbool.h>
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

struct nvs_fs {
    const void *flash_device;
    size_t offset;
    size_t sector_size;
    size_t sector_count;
};
struct flash_area {
    const void *fa_dev;
    size_t fa_off;
    size_t fa_size;
};
struct flash_pages_info { size_t size; };
struct k_mutex { pthread_mutex_t mutex; };
#define K_FOREVER 0
#define K_MUTEX_DEFINE(name) struct k_mutex name = {PTHREAD_MUTEX_INITIALIZER}

int nvs_mount(struct nvs_fs *fs);
ssize_t nvs_read(struct nvs_fs *fs, uint16_t id, void *data, size_t len);
ssize_t nvs_write(struct nvs_fs *fs, uint16_t id, const void *data, size_t len);
int nvs_delete(struct nvs_fs *fs, uint16_t id);
int flash_area_open(uint8_t id, const struct flash_area **area);
void flash_area_close(const struct flash_area *area);
bool flash_area_device_is_ready(const struct flash_area *area);
int flash_get_page_info_by_offs(const void *device, size_t offset, struct flash_pages_info *info);
void k_mutex_init(struct k_mutex *mutex);
void k_mutex_lock(struct k_mutex *mutex, int timeout);
void k_mutex_unlock(struct k_mutex *mutex);
int64_t k_uptime_get(void);

static inline uint16_t sys_get_le16(const uint8_t *p)
{
    return (uint16_t)p[0] | (uint16_t)p[1] << 8;
}
static inline uint32_t sys_get_le32(const uint8_t *p)
{
    return (uint32_t)sys_get_le16(p) | (uint32_t)sys_get_le16(p + 2) << 16;
}
static inline uint64_t sys_get_le64(const uint8_t *p)
{
    return (uint64_t)sys_get_le32(p) | (uint64_t)sys_get_le32(p + 4) << 32;
}
static inline void sys_put_le16(uint16_t value, uint8_t *p)
{
    p[0] = (uint8_t)value;
    p[1] = (uint8_t)(value >> 8);
}
static inline void sys_put_le32(uint32_t value, uint8_t *p)
{
    sys_put_le16((uint16_t)value, p);
    sys_put_le16((uint16_t)(value >> 16), p + 2);
}
static inline void sys_put_le64(uint64_t value, uint8_t *p)
{
    sys_put_le32((uint32_t)value, p);
    sys_put_le32((uint32_t)(value >> 32), p + 4);
}

static inline uint32_t crc32_ieee_update(uint32_t crc, const uint8_t *data, size_t len)
{
    crc = ~crc;
    for (size_t i = 0; i < len; ++i) {
        crc ^= data[i];
        for (unsigned bit = 0; bit < 8; ++bit)
            crc = (crc >> 1) ^ (0xedb88320U & (0U - (crc & 1U)));
    }
    return ~crc;
}
static inline uint32_t crc32_ieee(const uint8_t *data, size_t len)
{
    return crc32_ieee_update(0, data, len);
}

#endif
