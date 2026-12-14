pub mod codoon;
pub mod fit;
pub mod keep;
pub mod map;
pub mod phone_locate;
pub mod ui_bg;

use axum::extract::ConnectInfo;
use std::net::{IpAddr, SocketAddr};

#[inline]
pub fn is_loopback_addr(addr: Option<ConnectInfo<SocketAddr>>) -> bool {
    match addr {
        Some(ConnectInfo(sa)) => match sa.ip() {
            IpAddr::V4(v4) => v4.is_loopback(),
            IpAddr::V6(v6) => {
                v6.is_loopback()
                    || v6.to_ipv4_mapped().map(|v4| v4.is_loopback()).unwrap_or(false)
            }
        },
        None => false,
    }
}
