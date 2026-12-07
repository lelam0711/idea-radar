export function originalAmazonImageUrl(url) {
  let value = String(url ?? "").trim().replace(/\\([_*])/g, "$1");
  if (!/amazon\.(?:com|co\.[a-z]+|[a-z.]+)\/images\/I\/|media-amazon\.com\/images\/I\//i.test(value)) return value;
  if (/CLa%7C/i.test(value)) {
    value = value.replace(/\.\*CLa/i, "._CLa");
    value = value.replace(/_AC_[^./?]*\*\.(jpe?g|png|webp)(?:\?.*)?$/i, "._AC_SX1000_.$1");
    value = value.replace(/(?:\*)?\._AC_[^.]+_\.(jpe?g|png|webp)(?:\?.*)?$/i, "._AC_SX1000_.$1");
    value = value.replace(/_AC_[^.]+_\.(jpe?g|png|webp)(?:\?.*)?$/i, "_AC_SX1000_.$1");
    value = value.replace(/\*\.(jpe?g|png|webp)(?:\?.*)?$/i, "._AC_SX1000_.$1");
    return value;
  }
  return value.replace(/\._[^.]+_\.(jpe?g|png|webp)(?:\?.*)?$/i, ".$1");
}
