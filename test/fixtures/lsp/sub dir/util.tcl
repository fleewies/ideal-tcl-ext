# Accents in comments must not shift positions: été, naïve, ±.
proc ::util::clamp {value min max} {
    expr {max($min, min($max, $value))}
}
namespace eval ::util {}
