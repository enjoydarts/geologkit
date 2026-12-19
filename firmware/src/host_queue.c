#define _POSIX_C_SOURCE 200809L
#include "geologkit_core.h"
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>
#include <fcntl.h>

static int queue_write(const char *path, char operation, const char *id, const char *payload) {
    if (!path || !id || !*id || strlen(id) >= 128 || (payload && strlen(payload) >= 3900) || strchr(id, '\t') || strchr(id, '\n') || (payload && (strchr(payload, '\t') || strchr(payload, '\n')))) return -1;
    if (gl_queue_recover(path) != 0) return -1;
    FILE *file = fopen(path, "a");
    if (!file) return -1;
    const char *body = payload ? payload : "";
    uint32_t crc = 0xffffffffu;
    const char *parts[] = { &operation, "\0", id, "\0", body };
    size_t sizes[] = { 1, 1, strlen(id), 1, strlen(body) };
    for (size_t p = 0; p < 5; ++p) for (size_t i = 0; i < sizes[p]; ++i) {
        crc ^= (unsigned char)parts[p][i];
        for (unsigned bit = 0; bit < 8; ++bit) crc = (crc >> 1) ^ (0xedb88320u & (uint32_t)-(int32_t)(crc & 1));
    }
    crc = ~crc;
    int result = fprintf(file, "%c\t%s\t%s\t%08x\n", operation, id, body, crc);
    if (result < 0 || fflush(file) != 0 || fsync(fileno(file)) != 0) { fclose(file); return -1; }
    return fclose(file);
}
static bool queue_line_valid(const char *line, char *op, char *id, char *payload) {
    const char *id_start = strchr(line, '\t');
    if (!id_start || id_start != line + 1) return false;
    ++id_start;
    const char *body_start = strchr(id_start, '\t');
    if (!body_start) return false;
    size_t id_len = (size_t)(body_start - id_start);
    ++body_start;
    const char *crc_start = strchr(body_start, '\t');
    if (!crc_start) return false;
    size_t payload_len = (size_t)(crc_start - body_start);
    ++crc_start;
    if (id_len == 0 || id_len >= 128 || payload_len >= 3900 || strlen(crc_start) != 8) return false;
    *op = line[0];
    if ((*op == 'A' && payload_len != 0) || (*op != 'A' && *op != 'P')) return false;
    memcpy(id, id_start, id_len); id[id_len] = '\0';
    memcpy(payload, body_start, payload_len); payload[payload_len] = '\0';
    uint32_t expected = 0;
    for (size_t i = 0; i < 8; ++i) {
        char ch = crc_start[i];
        if (ch >= '0' && ch <= '9') expected = (expected << 4) | (uint32_t)(ch - '0');
        else if (ch >= 'a' && ch <= 'f') expected = (expected << 4) | (uint32_t)(ch - 'a' + 10);
        else return false;
    }
    uint32_t crc = 0xffffffffu;
    const char *parts[] = { op, "\0", id, "\0", payload };
    size_t sizes[] = { 1, 1, strlen(id), 1, strlen(payload) };
    for (size_t p = 0; p < 5; ++p) for (size_t i = 0; i < sizes[p]; ++i) {
        crc ^= (unsigned char)parts[p][i];
        for (unsigned bit = 0; bit < 8; ++bit) crc = (crc >> 1) ^ (0xedb88320u & (uint32_t)-(int32_t)(crc & 1));
    }
    return ~crc == expected;
}
int gl_queue_recover(const char *path) {
    if (!path) return -1;
    FILE *file = fopen(path, "rb");
    if (!file) return access(path, F_OK) == 0 ? -1 : 0;
    off_t valid_end = 0;
    char line[4096];
    while (fgets(line, sizeof line, file)) {
        size_t len = strlen(line);
        char op, id[128], payload[3900];
        if (len == 0 || line[len - 1] != '\n') break;
        line[len - 1] = '\0';
        if (!queue_line_valid(line, &op, id, payload) || (op != 'P' && op != 'A')) { fclose(file); return -1; }
        valid_end = ftello(file);
    }
    bool io_error = ferror(file) != 0;
    fclose(file);
    if (io_error) return -1;
    struct stat info;
    if (stat(path, &info) != 0) return -1;
    if (info.st_size == valid_end) return 0;
    int fd = open(path, O_WRONLY);
    if (fd < 0) return -1;
    int result = ftruncate(fd, valid_end);
    if (result == 0) result = fsync(fd);
    close(fd);
    return result;
}
int gl_queue_append(const char *path, const char *record_id, const char *payload) { return queue_write(path, 'P', record_id, payload); }
int gl_queue_ack(const char *path, const char *record_id) { return queue_write(path, 'A', record_id, ""); }
size_t gl_queue_pending(const char *path, char *out, size_t capacity) {
    if (!path || !out || capacity == 0) return 0;
    FILE *file = fopen(path, "r"); if (!file) return 0;
    char line[4096], ids[1024][128]; size_t count = 0;
    while (fgets(line, sizeof line, file)) {
        char op, id[128], payload[3900];
        if (!strchr(line, '\n')) { fclose(file); return 0; }
        line[strlen(line) - 1] = '\0';
        if (!queue_line_valid(line, &op, id, payload) || (op != 'P' && op != 'A')) { fclose(file); return 0; }
        size_t i; for (i = 0; i < count && strcmp(ids[i], id) != 0; ++i) {}
        if (op == 'A') { if (i < count) { ids[i][0] = '\0'; } }
        else if (op == 'P' && i == count && count < 1024) strcpy(ids[count++], id);
    }
    fclose(file);
    size_t written = 0;
    for (size_t i = 0; i < count; ++i) if (ids[i][0]) {
        size_t n = strlen(ids[i]); if (written + n + 2 > capacity) break;
        memcpy(out + written, ids[i], n); written += n; out[written++] = '\n';
    }
    out[written] = '\0'; return written;
}
