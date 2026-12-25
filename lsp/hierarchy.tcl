# Call hierarchy and type hierarchy for the language server (see docs/specs/hierarchy.md).
#
# Everything is derived from the per-document analysis kept by server.tcl
# (procs, calls, bodies, supers, cbs, cbcalls) and from its symbol indexes;
# nothing is parsed again. Each request rebuilds a small table (Hier) from
# the cached analyses, which only walks lists.
#
# Hier(defs)    qname -> list of defs {key qname kind start end nameStart nameEnd bs be}
#               (bs be: body range, -1 when the definition has no body)
# Hier(bodies)  key -> list of defs that have a body
# Hier(classes) qname -> list of {key start end nameStart nameEnd sys}
# Hier(par)     class -> list of {parent mixin}
# Hier(chi)     class -> list of {child mixin}

namespace eval ::tcllsp {
    variable Hier
    array set Hier {}
    # Inverted index: command name tail -> list of {key call}, built on the first
    # request after a document changed (server.tcl clears HierIdxOk in Ensure/RemoveDoc).
    variable HierIdx
    array set HierIdx {}
    variable HierIdxOk 0
    variable HierColOk 0
}

proc ::tcllsp::HierEnsureIdx {} {
    variable Docs
    variable HierIdx
    variable HierIdxOk
    variable HierColOk
    if {$HierIdxOk} {
        return
    }
    set HierColOk 0
    array unset HierIdx
    foreach key [lsort [array names Docs]] {
        Ensure $key
        foreach c [lsort -integer -index 2 [HierCalls $key]] {
            lappend HierIdx([namespace tail [lindex $c 0]]) [linsert $c 0 $key]
        }
    }
    set HierIdxOk 1
}

# Kinds of LSP symbols used by the items.
# 1 File, 5 Class, 6 Method, 9 Constructor, 12 Function.
proc ::tcllsp::HierKindNumber {kind} {
    switch -- $kind {
        method - classmethod - destructor {return 6}
        constructor {return 9}
        default {return 12}
    }
}

# Name of a class used as superclass/mixin/inherit argument: qualified name of
# an indexed class or "".
proc ::tcllsp::HierClassName {name ns cname} {
    variable ProcIdx
    if {[string match ::* $name]} {
        set cands [list $name]
    } else {
        set cands [list [Qualify $ns $name] [Qualify [NsOf $cname] $name] [Qualify :: $name]]
    }
    foreach q $cands {
        if {[info exists ProcIdx($q)] && [ProcKind $q] eq "class"} {
            return $q
        }
    }
    return ""
}

proc ::tcllsp::HierGet {d k} {
    if {[dict exists $d $k]} {
        return [dict get $d $k]
    }
    return {}
}

proc ::tcllsp::HierBodies {key} {
    variable Hier
    expr {[info exists Hier(bodies,$key)] ? $Hier(bodies,$key) : {}}
}

proc ::tcllsp::HierCollect {} {
    variable Docs
    variable Hier
    variable HierColOk
    HierEnsureIdx
    if {$HierColOk} {
        return
    }
    set HierColOk 1
    array unset Hier
    array set Hier {defs {} bodies {} classes {} par {} chi {}}
    set defs {}
    set raw {}
    set seen {}
    foreach key [lsort [array names Docs]] {
        Ensure $key
        set a [dict get $Docs($key) analysis]
        set mine {}
        foreach b [dict get $a bodies] {
            set d [dict create key $key qname [dict get $b qname] kind [dict get $b kind] \
                start [dict get $b start] end [dict get $b end] \
                nameStart [dict get $b nameStart] nameEnd [dict get $b nameEnd] \
                bs [dict get $b bs] be [dict get $b be]]
            lappend mine $d
            dict set seen $key,[dict get $b nameStart] 1
            if {[dict get $b kind] ne "classmethod"} {
                dict lappend defs [dict get $b qname] $d
            }
        }
        set Hier(bodies,$key) $mine
        set br {}
        foreach d $mine {
            lappend br [list [dict get $d bs] [dict get $d be] $d]
        }
        set Hier(br,$key) $br
        foreach p [dict get $a procs] {
            set kind [dict get $p kind]
            if {$kind eq "class"} {
                dict lappend Hier(classes) [dict get $p qname] [list $key [dict get $p start] [dict get $p end] \
                    [dict get $p nameStart] [dict get $p nameEnd] [expr {[dict exists $p sys] ? [dict get $p sys] : "oo"}]]
            } elseif {![dict exists $seen $key,[dict get $p nameStart]]} {
                # Declared without a body here (itcl: the body is an itcl::body elsewhere)
                dict lappend defs [dict get $p qname] [dict create key $key qname [dict get $p qname] kind $kind \
                    start [dict get $p start] end [dict get $p end] \
                    nameStart [dict get $p nameStart] nameEnd [dict get $p nameEnd] bs -1 be -1]
            }
        }
        foreach s [dict get $a supers] {
            lappend raw $s
        }
    }
    set Hier(defs) $defs
    # Inheritance between the classes the index knows
    foreach s $raw {
        lassign $s cname ns kind names
        foreach nm $names {
            set parent [HierClassName [lindex $nm 0] $ns $cname]
            if {$parent eq "" || $parent eq $cname} {
                continue
            }
            set mixin [expr {$kind eq "mixin"}]
            if {[list $parent $mixin] ni [HierGet $Hier(par) $cname]} {
                dict lappend Hier(par) $cname [list $parent $mixin]
                dict lappend Hier(chi) $parent [list $cname $mixin]
            }
        }
    }
}

# The class and its ancestors (superclasses and mixins), nearest first.
proc ::tcllsp::HierAncestors {cls} {
    variable Hier
    set out {}
    set todo [list $cls]
    while {[llength $todo]} {
        set c [lindex $todo 0]
        set todo [lrange $todo 1 end]
        foreach pm [HierGet $Hier(par) $c] {
            set p [lindex $pm 0]
            if {$p ni $out && $p ne $cls} {
                lappend out $p
                lappend todo $p
            }
        }
    }
    return $out
}

# The proc or method a command word refers to: qualified name or "".
# my/self/$this calls (not strict) may name a method of a superclass.
proc ::tcllsp::HierResolve {name ns class imports strict} {
    variable ProcIdx
    set r [FindCommand $name $ns $class $imports]
    if {$r ne ""} {
        if {[lindex $r 1] in {proc method}} {
            return [lindex $r 0]
        }
        return ""
    }
    if {!$strict && [string first :: $name] >= 0} {
        set cls [Qualify :: [namespace qualifiers $name]]
        set tail [namespace tail $name]
    } elseif {$class ne "" && [string first :: $name] < 0} {
        set cls $class
        set tail $name
    } else {
        return ""
    }
    foreach anc [HierAncestors $cls] {
        if {[info exists ProcIdx(${anc}::$tail)] && [ProcKind ${anc}::$tail] in {proc method}} {
            return ${anc}::$tail
        }
    }
    return ""
}

# ------------------------------------------------------------ items

proc ::tcllsp::HierDetail {qname} {
    set d [string trimleft [NsOf $qname] :]
    return $d
}

# A JSON range built directly: the hot path of incoming calls (json::obj escapes
# every key).
proc ::tcllsp::HierRange {a start end} {
    set starts [dict get $a lineStarts]
    set l1 [expr {max(0, [lsearch -bisect -integer $starts $start])}]
    set l2 [expr {max(0, [lsearch -bisect -integer $starts $end])}]
    return "\{\"start\":\{\"line\":$l1,\"character\":[expr {$start - [lindex $starts $l1]}]\},\"end\":\{\"line\":$l2,\"character\":[expr {$end - [lindex $starts $l2]}]\}\}"
}

proc ::tcllsp::HierItem {d {extra {}}} {
    variable Docs
    set key [dict get $d key]
    set a [dict get $Docs($key) analysis]
    set detail [HierDetail [dict get $d qname]]
    if {$extra ne ""} {
        set detail [string trim "$detail \u00b7 $extra" " \u00b7"]
    }
    set q [dict get $d qname]
    return "\{\"name\":[json::str [string trimleft $q :]],\"kind\":[HierKindNumber [dict get $d kind]],\"detail\":[json::str $detail],\"uri\":[json::str [dict get $Docs($key) uri]],\"range\":[HierRange $a [dict get $d start] [dict get $d end]],\"selectionRange\":[HierRange $a [dict get $d nameStart] [dict get $d nameEnd]],\"data\":\{\"qname\":[json::str $q]\}\}"
}

# The item of a file: calls outside any proc or method.
proc ::tcllsp::HierFileItem {key} {
    variable Docs
    set a [dict get $Docs($key) analysis]
    set end [string length [dict get $Docs($key) text]]
    json::obj name [json::str [file tail [UriToPath [dict get $Docs($key) uri]]]] kind 1 \
        detail [json::str file] uri [json::str [dict get $Docs($key) uri]] \
        range [Range $a 0 $end] selectionRange [Range $a 0 0] \
        data [json::obj file true]
}

proc ::tcllsp::HierCallerItem {key caller} {
    if {$caller eq ""} {
        return [HierFileItem $key]
    }
    return [HierItem $caller]
}

# The definition to show for a qualified name: one with a body first.
proc ::tcllsp::HierDefOf {qname} {
    variable Hier
    set defs [HierGet $Hier(defs) $qname]
    foreach d $defs {
        if {[dict get $d bs] >= 0} {
            return $d
        }
    }
    return [lindex $defs 0]
}

# What an item received from the client designates: {proc def}, {class qname},
# {file key} or {}. Found by its uri and selection start, so items stay valid
# when the client sends back a copy.
proc ::tcllsp::HierLocate {item} {
    variable Docs
    variable Hier
    set uri [dict get $item uri]
    set key [Key $uri]
    if {![Ensure $key]} {
        return {}
    }
    set a [dict get $Docs($key) analysis]
    set text [dict get $Docs($key) text]
    set off [Offset $a $text [dict get $item selectionRange start]]
    if {[dict exists $item kind] && [dict get $item kind] == 1} {
        return [list file $key]
    }
    if {[dict exists $item kind] && [dict get $item kind] == 5} {
        foreach {q defs} $Hier(classes) {
            foreach d $defs {
                if {[lindex $d 0] eq $key && [lindex $d 3] == $off} {
                    return [list class $q]
                }
            }
        }
        return {}
    }
    foreach d [HierBodies $key] {
        if {[dict get $d nameStart] == $off} {
            return [list proc $d]
        }
    }
    foreach {q defs} $Hier(defs) {
        foreach d $defs {
            if {[dict get $d key] eq $key && [dict get $d nameStart] == $off} {
                return [list proc $d]
            }
        }
    }
    return {}
}

# ------------------------------------------------------------ call hierarchy

# The definition at a position, if the cursor is on a definition name.
proc ::tcllsp::HierDefAt {key offset} {
    variable Hier
    foreach d [HierBodies $key] {
        if {[dict get $d kind] ne "classmethod" && [dict get $d nameStart] <= $offset && $offset <= [dict get $d nameEnd]} {
            return $d
        }
    }
    foreach {q defs} $Hier(defs) {
        foreach d $defs {
            if {[dict get $d key] eq $key && [dict get $d nameStart] <= $offset && $offset <= [dict get $d nameEnd]} {
                return $d
            }
        }
    }
    return {}
}

proc ::tcllsp::PrepareCallHierarchy {params} {
    variable Docs
    variable Hier
    set key [Key [dict get $params textDocument uri]]
    if {![Ensure $key]} {
        return null
    }
    HierCollect
    set a [dict get $Docs($key) analysis]
    set offset [Offset $a [dict get $Docs($key) text] [dict get $params position]]
    set d [HierDefAt $key $offset]
    if {$d eq ""} {
        # A call: resolved like the checker does, including inherited methods.
        set imports [dict get $a imports]
        foreach c [dict get $a calls] {
            lassign $c name ns s e argc class strict
            if {$s <= $offset && $offset <= $e} {
                set q [HierResolve $name $ns $class $imports $strict]
                if {$q ne ""} {
                    set d [HierDefOf $q]
                    break
                }
            }
        }
    }
    if {$d eq ""} {
        foreach c [dict get $a cbcalls] {
            lassign $c name ns s e
            if {$s <= $offset && $offset <= $e} {
                set q [HierResolve $name $ns {} [dict get $a imports] 1]
                if {$q ne ""} {
                    set d [HierDefOf $q]
                }
            }
        }
    }
    if {$d eq ""} {
        # The word itself: a command name resolved from its namespace.
        set r [CommandAt $key [dict get $params position]]
        if {$r ne "" && [lindex $r 1] in {proc method}} {
            set d [HierDefOf [lindex $r 0]]
        }
    }
    if {$d eq ""} {
        return null
    }
    # Several definitions (declaration and body): the one with a body, else this one
    set best [HierDefOf [dict get $d qname]]
    if {$best eq ""} {
        set best $d
    }
    return [json::arr [list [HierItem $best]]]
}

# Innermost definition with a body that contains an offset of document key.
proc ::tcllsp::HierCaller {key offset} {
    variable Hier
    set best {}
    set len inf
    if {![info exists Hier(br,$key)]} {
        return {}
    }
    foreach b $Hier(br,$key) {
        lassign $b bs be d
        if {$bs <= $offset && $offset < $be && $be - $bs < $len} {
            set best $d
            set len [expr {$be - $bs}]
        }
    }
    return $best
}

# The calls of document key as {name ns start end class strict callback};
# with tail, only those whose command name ends with it.
proc ::tcllsp::HierCalls {key {tail {}}} {
    variable Docs
    set a [dict get $Docs($key) analysis]
    set cbs [dict get $a cbs]
    set out {}
    set seen {}
    foreach c [dict get $a cbcalls] {
        lassign $c name ns s e
        if {$tail ne "" && [namespace tail $name] ne $tail} {
            continue
        }
        dict set seen $s 1
        lappend out [list $name $ns $s $e {} 1 1]
    }
    foreach c [dict get $a calls] {
        lassign $c name ns s e argc class strict
        if {$tail ne "" && [namespace tail $name] ne $tail} {
            continue
        }
        if {[dict exists $seen $s]} {
            continue
        }
        set cb 0
        foreach r $cbs {
            if {[lindex $r 0] <= $s && $s < [lindex $r 1]} {
                set cb 1
                break
            }
        }
        lappend out [list $name $ns $s $e $class $strict $cb]
    }
    return $out
}

proc ::tcllsp::IncomingCalls {params} {
    variable Docs
    variable Hier
    HierCollect
    set loc [HierLocate [dict get $params item]]
    if {[lindex $loc 0] ne "proc"} {
        return [json::arr {}]
    }
    set target [dict get [lindex $loc 1] qname]
    set tail [namespace tail $target]
    set groups {}
    set order {}
    variable HierIdx
    HierEnsureIdx
    set prev {}
    set ents [expr {[info exists HierIdx($tail)] ? $HierIdx($tail) : {}}]
    foreach en $ents {
        lassign $en key name ns s e class strict
        if {![info exists Docs($key)]} {
            continue
        }
        if {$key ne $prev} {
            set prev $key
            set a [dict get $Docs($key) analysis]
            set imports [dict get $a imports]
        }
        if {[HierResolve $name $ns $class $imports $strict] ne $target} {
            continue
        }
        set caller [HierCaller $key $s]
        set gk $key,[expr {$caller eq "" ? "file" : [dict get $caller nameStart]}]
        if {![dict exists $groups $gk]} {
            dict set groups $gk [list $key $caller {}]
            lappend order $gk
        }
        set g [dict get $groups $gk]
        lset g 2 [linsert [lindex $g 2] end [HierRange $a $s $e]]
        dict set groups $gk $g
    }
    set out {}
    foreach gk $order {
        lassign [dict get $groups $gk] key caller ranges
        lappend out "\{\"from\":[HierCallerItem $key $caller],\"fromRanges\":[json::arr $ranges]\}"
    }
    return [json::arr $out]
}

proc ::tcllsp::OutgoingCalls {params} {
    variable Docs
    variable Hier
    HierCollect
    set loc [HierLocate [dict get $params item]]
    set scopes {}
    switch -- [lindex $loc 0] {
        proc {
            set q [dict get [lindex $loc 1] qname]
            foreach d [HierGet $Hier(defs) $q] {
                if {[dict get $d bs] >= 0} {
                    lappend scopes [list [dict get $d key] $d]
                }
            }
        }
        file {
            lappend scopes [list [lindex $loc 1] {}]
        }
        default {
            return [json::arr {}]
        }
    }
    set groups {}
    set order {}
    foreach sc $scopes {
        lassign $sc key d
        set a [dict get $Docs($key) analysis]
        set imports [dict get $a imports]
        foreach c [HierCalls $key] {
            lassign $c name ns s e class strict cb
            if {[HierCaller $key $s] ne $d} {
                continue
            }
            set q [HierResolve $name $ns $class $imports $strict]
            if {$q eq ""} {
                continue
            }
            set gk $q,$cb
            if {![dict exists $groups $gk]} {
                dict set groups $gk [list $q $cb {}]
                lappend order $gk
            }
            set g [dict get $groups $gk]
            lset g 2 [linsert [lindex $g 2] end [HierRange $a $s $e]]
            dict set groups $gk $g
        }
    }
    set out {}
    foreach gk $order {
        lassign [dict get $groups $gk] q cb ranges
        lappend out [json::obj to [HierItem [HierDefOf $q] [expr {$cb ? "callback" : ""}]] fromRanges [json::arr $ranges]]
    }
    return [json::arr $out]
}

# ------------------------------------------------------------ type hierarchy

proc ::tcllsp::HierClassItem {qname {extra {}}} {
    variable Docs
    variable Hier
    set c [lindex [dict get $Hier(classes) $qname] 0]
    lassign $c key start end nameStart nameEnd sys
    set a [dict get $Docs($key) analysis]
    set detail [expr {$sys eq "itcl" ? "itcl::class" : "oo::class"}]
    if {$extra ne ""} {
        append detail " \u00b7 $extra"
    }
    json::obj name [json::str [string trimleft $qname :]] kind 5 detail [json::str $detail] \
        uri [json::str [dict get $Docs($key) uri]] \
        range [Range $a $start $end] selectionRange [Range $a $nameStart $nameEnd] \
        data [json::obj qname [json::str $qname]]
}

proc ::tcllsp::PrepareTypeHierarchy {params} {
    variable Docs
    variable Hier
    set key [Key [dict get $params textDocument uri]]
    if {![Ensure $key]} {
        return null
    }
    HierCollect
    set doc $Docs($key)
    set a [dict get $doc analysis]
    set text [dict get $doc text]
    set offset [Offset $a $text [dict get $params position]]
    lassign [TokenAt $text $offset] tok s e isVar
    if {$tok eq "" || $isVar} {
        return null
    }
    lassign [ScopeAt $a $offset] scope
    lassign $scope - - ns
    set q [HierClassName $tok $ns {}]
    if {$q eq ""} {
        # The class name as written in a superclass/mixin/inherit word
        foreach sp [dict get $a supers] {
            lassign $sp cname sns kind names
            foreach nm $names {
                if {[lindex $nm 1] <= $offset && $offset <= [lindex $nm 2]} {
                    set q [HierClassName [lindex $nm 0] $sns $cname]
                }
            }
        }
    }
    if {$q eq "" || ![dict exists $Hier(classes) $q]} {
        return null
    }
    return [json::arr [list [HierClassItem $q]]]
}

proc ::tcllsp::HierRelatives {item which} {
    variable Hier
    HierCollect
    set loc [HierLocate $item]
    if {[lindex $loc 0] ne "class"} {
        return [json::arr {}]
    }
    set q [lindex $loc 1]
    set out {}
    foreach pm [HierGet $Hier($which) $q] {
        lassign $pm other mixin
        if {[dict exists $Hier(classes) $other]} {
            lappend out [HierClassItem $other [expr {$mixin ? "mixin" : ""}]]
        }
    }
    return [json::arr $out]
}

proc ::tcllsp::Supertypes {params} {
    HierRelatives [dict get $params item] par
}

proc ::tcllsp::Subtypes {params} {
    HierRelatives [dict get $params item] chi
}
