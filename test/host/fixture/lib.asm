/// Screen memory
.const screen=$0400
init: rts
/// Plot a point
.macro Draw(x,y) {
 lda #x
 ldx #y
}
