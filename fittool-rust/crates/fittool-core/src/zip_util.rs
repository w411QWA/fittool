use crate::rng::now_unix_ms;
use crate::{FitToolError, Result};
use chrono::{Datelike, FixedOffset, TimeZone, Timelike};
use encoding_rs::GBK;
use flate2::read::DeflateDecoder;
use std::io::Read;

/// Maximum decompressed bytes per ZIP entry (64 MB) to defend against zip bombs.
pub const MAX_ZIP_ENTRY_BYTES: usize = 64 * 1024 * 1024;
/// Maximum total decompressed bytes across all entries in one ZIP archive (128 MB).
pub const MAX_ZIP_TOTAL_BYTES: usize = 128 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct ZipEntry {
    pub name: String,
    pub data: Vec<u8>,
}

const CRC32_TABLE: [u32; 256] = {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if (c & 1) != 0 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
            k += 1;
        }
        table[i] = c;
        i += 1;
    }
    table
};

/// Fast table-driven IEEE 802.3 CRC-32.
#[inline]
pub fn crc32(buf: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in buf {
        let idx = ((crc ^ (b as u32)) & 0xff) as usize;
        crc = (crc >> 8) ^ CRC32_TABLE[idx];
    }
    crc ^ 0xffff_ffff
}

/// Build an uncompressed (STORE) UTF-8 ZIP archive (compatible with Windows Explorer, macOS, Keep, Codoon).
pub fn zip_store(entries: &[ZipEntry]) -> Vec<u8> {
    let tz = FixedOffset::east_opt(8 * 3600).unwrap();
    let now = tz
        .timestamp_millis_opt(now_unix_ms())
        .single()
        .unwrap_or_else(|| tz.timestamp_opt(0, 0).unwrap());
    let dos_time: u16 = (((now.hour() & 0x1f) << 11)
        | ((now.minute() & 0x3f) << 5)
        | ((now.second() >> 1) & 0x1f)) as u16;
    let year = now.year().saturating_sub(1980).clamp(0, 127) as u32;
    let dos_date: u16 = ((year << 9) | ((now.month() & 0x0f) << 5) | (now.day() & 0x1f)) as u16;

    let local_cap: usize = entries
        .iter()
        .map(|e| 30 + e.name.len().min(u16::MAX as usize) + e.data.len())
        .sum();
    let central_cap: usize = entries
        .iter()
        .map(|e| 46 + e.name.len().min(u16::MAX as usize))
        .sum();
    let mut local = Vec::with_capacity(local_cap + central_cap + 22);
    let mut central = Vec::with_capacity(central_cap);

    for entry in entries {
        let name_bytes = entry.name.as_bytes();
        let data = &entry.data;
        let crc = crc32(data);
        let offset = local.len() as u32;
        let name_len = name_bytes.len().min(u16::MAX as usize) as u16;
        let data_len = data.len() as u32;

        // Local file header (30 bytes)
        local.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        local.extend_from_slice(&20u16.to_le_bytes()); // version needed
        local.extend_from_slice(&0x0800u16.to_le_bytes()); // UTF-8 filename flag
        local.extend_from_slice(&0u16.to_le_bytes()); // method = STORE
        local.extend_from_slice(&dos_time.to_le_bytes());
        local.extend_from_slice(&dos_date.to_le_bytes());
        local.extend_from_slice(&crc.to_le_bytes());
        local.extend_from_slice(&data_len.to_le_bytes());
        local.extend_from_slice(&data_len.to_le_bytes());
        local.extend_from_slice(&name_len.to_le_bytes());
        local.extend_from_slice(&0u16.to_le_bytes()); // extra len
        local.extend_from_slice(&name_bytes[..name_len as usize]);
        local.extend_from_slice(data);

        // Central directory header (46 bytes)
        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0x0800u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&dos_time.to_le_bytes());
        central.extend_from_slice(&dos_date.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&data_len.to_le_bytes());
        central.extend_from_slice(&data_len.to_le_bytes());
        central.extend_from_slice(&name_len.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes()); // extra len
        central.extend_from_slice(&0u16.to_le_bytes()); // comment len
        central.extend_from_slice(&0u16.to_le_bytes()); // disk number
        central.extend_from_slice(&0u16.to_le_bytes()); // internal attr
        central.extend_from_slice(&0u32.to_le_bytes()); // external attr
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(&name_bytes[..name_len as usize]);
    }

    let cd_offset = local.len() as u32;
    let cd_size = central.len() as u32;
    let count = entries.len().min(u16::MAX as usize) as u16;

    local.extend_from_slice(&central);
    // EOCD (22 bytes)
    local.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    local.extend_from_slice(&0u16.to_le_bytes());
    local.extend_from_slice(&0u16.to_le_bytes());
    local.extend_from_slice(&count.to_le_bytes());
    local.extend_from_slice(&count.to_le_bytes());
    local.extend_from_slice(&cd_size.to_le_bytes());
    local.extend_from_slice(&cd_offset.to_le_bytes());
    local.extend_from_slice(&0u16.to_le_bytes());
    local
}

fn read_u16_le(buf: &[u8], off: usize) -> Result<u16> {
    let end = off
        .checked_add(2)
        .ok_or_else(|| FitToolError::bad_request("ZIP 偏移溢出"))?;
    let slice = buf
        .get(off..end)
        .ok_or_else(|| FitToolError::bad_request("ZIP 数据截断"))?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(buf: &[u8], off: usize) -> Result<u32> {
    let end = off
        .checked_add(4)
        .ok_or_else(|| FitToolError::bad_request("ZIP 偏移溢出"))?;
    let slice = buf
        .get(off..end)
        .ok_or_else(|| FitToolError::bad_request("ZIP 数据截断"))?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

/// Safely unzip STORE (0) and DEFLATE (8) entries with UTF-8/GBK filename decoding, CRC-32 check, and zip-bomb guard.
pub fn unzip_buffer(zip_buf: &[u8]) -> Result<Vec<ZipEntry>> {
    if zip_buf.len() < 22 {
        return Err(FitToolError::bad_request("无效的 ZIP 文件（长度不足）"));
    }

    let min_pos = zip_buf.len().saturating_sub(22 + 65536);
    let mut eocd_offset = None;
    for pos in (min_pos..=zip_buf.len() - 22).rev() {
        if zip_buf[pos..pos + 4] == [0x50, 0x4b, 0x05, 0x06] {
            let comment_len = read_u16_le(zip_buf, pos + 20)? as usize;
            if pos + 22 + comment_len == zip_buf.len() {
                eocd_offset = Some(pos);
                break;
            }
        }
    }
    let eocd_offset =
        eocd_offset.ok_or_else(|| FitToolError::bad_request("无效的 ZIP 文件（找不到目录）"))?;

    let entry_count = read_u16_le(zip_buf, eocd_offset + 10)? as usize;
    let cd_offset = read_u32_le(zip_buf, eocd_offset + 16)? as usize;
    if entry_count == 0 || entry_count > 10_000 {
        return Err(FitToolError::bad_request("ZIP 文件条目异常"));
    }

    let mut entries = Vec::with_capacity(entry_count.min(256));
    let mut cursor = cd_offset;
    let mut total_uncompressed = 0usize;

    for _ in 0..entry_count {
        if read_u32_le(zip_buf, cursor)? != 0x0201_4b50 {
            return Err(FitToolError::bad_request("ZIP 中央目录损坏"));
        }
        let flags = read_u16_le(zip_buf, cursor + 8)?;
        let method = read_u16_le(zip_buf, cursor + 10)?;
        let expected_crc = read_u32_le(zip_buf, cursor + 16)?;
        let comp_size = read_u32_le(zip_buf, cursor + 20)? as usize;
        let name_len = read_u16_le(zip_buf, cursor + 28)? as usize;
        let extra_len = read_u16_le(zip_buf, cursor + 30)? as usize;
        let comment_len = read_u16_le(zip_buf, cursor + 32)? as usize;
        let local_offset = read_u32_le(zip_buf, cursor + 42)? as usize;

        let name_start = cursor
            .checked_add(46)
            .ok_or_else(|| FitToolError::bad_request("ZIP 偏移溢出"))?;
        let name_end = name_start
            .checked_add(name_len)
            .ok_or_else(|| FitToolError::bad_request("ZIP 偏移溢出"))?;
        let raw_name = zip_buf
            .get(name_start..name_end)
            .ok_or_else(|| FitToolError::bad_request("ZIP 文件名越界"))?;

        let name = if (flags & 0x0800) != 0 {
            String::from_utf8_lossy(raw_name).into_owned()
        } else {
            let (cow, _, had_err) = GBK.decode(raw_name);
            if had_err {
                String::from_utf8_lossy(raw_name).into_owned()
            } else {
                cow.into_owned()
            }
        };

        if read_u32_le(zip_buf, local_offset)? != 0x0403_4b50 {
            return Err(FitToolError::bad_request(format!("ZIP 本地文件头损坏：{name}")));
        }
        let local_name_len = read_u16_le(zip_buf, local_offset + 26)? as usize;
        let local_extra_len = read_u16_le(zip_buf, local_offset + 28)? as usize;
        let data_start = local_offset
            .checked_add(30)
            .and_then(|v| v.checked_add(local_name_len))
            .and_then(|v| v.checked_add(local_extra_len))
            .ok_or_else(|| FitToolError::bad_request("ZIP 偏移溢出"))?;
        let data_end = data_start
            .checked_add(comp_size)
            .ok_or_else(|| FitToolError::bad_request("ZIP 数据长度溢出"))?;
        let raw_data = zip_buf
            .get(data_start..data_end)
            .ok_or_else(|| FitToolError::bad_request(format!("ZIP 数据区越界：{name}")))?;

        let remaining_budget = MAX_ZIP_TOTAL_BYTES.saturating_sub(total_uncompressed);
        let entry_cap = MAX_ZIP_ENTRY_BYTES.min(remaining_budget);

        let data = match method {
            0 => {
                if raw_data.len() > entry_cap {
                    return Err(FitToolError::bad_request(format!("ZIP 条目过大：{name}")));
                }
                raw_data.to_vec()
            }
            8 => {
                let mut decoder = DeflateDecoder::new(raw_data);
                let mut out = Vec::new();
                let mut limited = (&mut decoder).take((entry_cap + 1) as u64);
                limited
                    .read_to_end(&mut out)
                    .map_err(|_| FitToolError::bad_request(format!("ZIP 解压失败：{name}")))?;
                if out.len() > entry_cap {
                    return Err(FitToolError::bad_request(format!("ZIP 解压体积超过安全上限：{name}")));
                }
                out
            }
            _ => {
                return Err(FitToolError::bad_request(format!(
                    "不支持的 ZIP 压缩方式（条目：{name}）"
                )));
            }
        };

        if crc32(&data) != expected_crc {
            return Err(FitToolError::bad_request(format!("ZIP 条目校验失败（CRC 不匹配）：{name}")));
        }

        total_uncompressed = total_uncompressed.saturating_add(data.len());
        if total_uncompressed > MAX_ZIP_TOTAL_BYTES {
            return Err(FitToolError::bad_request("ZIP 总解压体积超过安全上限"));
        }

        entries.push(ZipEntry { name, data });
        cursor = cursor
            .checked_add(46)
            .and_then(|v| v.checked_add(name_len))
            .and_then(|v| v.checked_add(extra_len))
            .and_then(|v| v.checked_add(comment_len))
            .ok_or_else(|| FitToolError::bad_request("ZIP 中央目录指针溢出"))?;
    }

    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc32_standard_vector() {
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
    }

    #[test]
    fn zip_roundtrip_utf8() {
        let entries = vec![
            ZipEntry {
                name: "校园跑/3km跑步数据/12月7日-12月13日/12月13号 3km.fit".into(),
                data: b"hello fit binary".to_vec(),
            },
            ZipEntry {
                name: "meta.json".into(),
                data: br#"{"ok":true}"#.to_vec(),
            },
        ];
        let zipped = zip_store(&entries);
        let unzipped = unzip_buffer(&zipped).unwrap();
        assert_eq!(unzipped.len(), 2);
        assert_eq!(unzipped[0].name, entries[0].name);
        assert_eq!(unzipped[0].data, entries[0].data);
        assert_eq!(unzipped[1].data, entries[1].data);
    }

    #[test]
    fn unzip_rejects_corrupted_crc() {
        let mut zipped = zip_store(&[ZipEntry {
            name: "a.fit".into(),
            data: b"original payload bytes".to_vec(),
        }]);
        // Flip one byte inside the stored payload
        let payload_pos = 30 + "a.fit".len();
        zipped[payload_pos] ^= 0xff;
        assert!(unzip_buffer(&zipped).is_err());
    }
}
