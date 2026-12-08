#
# Copyright (C) 2025 LeZi <LeZi9916@github>
#
# This is free software, licensed under the Apache License 2.0.
#

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-photonicat-manager
PKG_VERSION:=1.0.0
PKG_RELEASE:=1

PKG_MAINTAINER:=LeZi <LeZi9916@github>
PKG_LICENSE:=Apache-2.0

LUCI_TITLE:=LuCI support for the Photonicat power management daemon
LUCI_DESCRIPTION:=Shows the battery status on the status overview page and adds \
	a Device Management page covering the pcat ubus object.
LUCI_DEPENDS:=+luci-base +luci-mod-status
LUCI_PKGARCH:=all

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
