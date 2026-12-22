"""
問題(項のリスト)から、作問条件の判定や記録・分析に使える「指標」を測る、純粋な計算ロジック。

このファイルはTkinter(画面表示)にも、問題生成(problem_generator.py)にも依存しない。
「符号付きの項のリストを渡すと、繰り上がり回数・負になる回数・答えなどを返す」
という計算だけを行う。

problem_generator.pyは、ここで測った指標が目標条件に合っているかで
作った問題を採用するかを決める。記録(records_store.py)側も、
同じ関数で測った値をそのまま保存・表示に使える。

termsの形: 符号付き整数のリスト。例: [123,-45,6789]
(区切り線や合計は含めない。problem_generator.generate_problems()の戻り値を
 渡したいときは、整数だけを取り出して、末尾の合計を除く)
"""

import functools


def split_digits_reversed(number):
    """整数の各桁を、下の桁(1の位)から順に並べたリストで返す。
    例: 1230 -> [0,3,2,1]。符号は無視する(絶対値の桁を返す)。"""
    return [int(ch) for ch in str(abs(number))[::-1]]


def count_column_carries(running_total,term):
    """「途中までの合計」に「次の項」を加減するときの、繰り上がり・繰り下がりの回数を数える。

    戻り値: (繰り上がりの回数, 繰り下がりの回数)

    数え方は「桁ペア方式」。同じ位どうしの数だけを見て、前の桁からの繰り上がり・
    繰り下がりの影響(連鎖)は考えない。たとえば:
        303+248 -> 一の位が 3+8=11 で1回。他の位は10未満 -> 1回
        395+65  -> 一の位 5+5=10、十の位 9+6=15 で2回
        99+1    -> 一の位 9+1=10 の1回だけ(十の位は 9+0 なので数えない)

    符号の扱い:
        同じ符号どうしを加える(正+正、負+負)  -> 絶対値の足し算。位ごとの和が10以上なら繰り上がり
        違う符号を加える(正+負、負+正)        -> 絶対値の引き算(大きい方 − 小さい方)。
                                                  大きい方の位の数が小さい方より小さければ繰り下がり
    途中の合計または項が0のときは、どちらも0回。
    """
    if running_total==0 or term==0:
        return 0,0

    running_digits=split_digits_reversed(running_total)
    term_digits=split_digits_reversed(term)
    has_same_sign=(running_total>0)==(term>0)

    if has_same_sign:
        #zip()は短い方に合わせて止まる。長い方の余った桁は相手が0なので、繰り上がりは起きない
        carry_count=0
        for running_digit,term_digit in zip(running_digits,term_digits):
            if running_digit+term_digit>=10:
                carry_count+=1
        return carry_count,0

    if abs(running_total)>=abs(term):
        larger_digits,smaller_digits=running_digits,term_digits
    else:
        larger_digits,smaller_digits=term_digits,running_digits

    borrow_count=0
    for larger_digit,smaller_digit in zip(larger_digits,smaller_digits):
        if larger_digit<smaller_digit:
            borrow_count+=1
    return 0,borrow_count


def analyze_problem(terms,count_carries=True):
    """1問ぶん(符号付きの項のリスト)を分析して、指標の辞書を返す。

    戻り値のキー:
        term_count            項の数
        digit_lengths         各項の桁数のリスト
        negative_term_count   引き算の項の数
        negative_ratio_percent 引き算の項の割合(%)
        running_totals        各項を足した後の合計の推移(最初の項だけの時点から最後まで)
        negative_steps        途中経過がマイナスだった時点の数(最初の項の時点も含む)
        ever_negative         一度でもマイナスになったか
        negative_crossings    正(0を含む)からマイナスへ変わった回数
        final_total           最終的な答え
        carry_count           繰り上がり(足すとき)の回数(全ステップの合計)
        borrow_count          繰り下がり(引くとき)の回数(全ステップの合計)
        carry_borrow_total    繰り上がり+繰り下がり
        digit_counts          0〜9の各数字が、全項で何回出てきたか({"0":回数,...})

    繰り上がり・繰り下がりは、10を使う玉の操作(10と、5と10の両方)の回数。途中で負にならない問題では、
    桁ペア方式(count_column_carries)の回数といつも同じになるので、速いそちらで数える。
    負になる問題は、補数の形のまま玉を動かして数える(analyze_bead_moves)。12月22日までは、
    負の間も絶対値どうしの桁ペア方式で数えていた。
    count_carries=Falseなら、繰り上がり・繰り下がりを数えずに0にする(要らないときに時間を省く)。
    """
    running_totals=[]
    running_total=0
    for term in terms:
        running_total+=term
        running_totals.append(running_total)

    negative_steps=0
    negative_crossings=0
    for step_index,total_at_step in enumerate(running_totals):
        if total_at_step<0:
            negative_steps+=1
            #最初の項の時点でマイナスの場合は「変わった」ではないので数えない
            if step_index>0 and running_totals[step_index-1]>=0:
                negative_crossings+=1

    carry_count=0
    borrow_count=0
    if not count_carries:
        pass
    elif negative_steps>0:
        moves=analyze_bead_moves(terms)
        carry_count=moves["add"]["ten"]+moves["add"]["combo"]
        borrow_count=moves["sub"]["ten"]+moves["sub"]["combo"]
    else:
        for step_index in range(1,len(terms)):
            carries,borrows=count_column_carries(running_totals[step_index-1],terms[step_index])
            carry_count+=carries
            borrow_count+=borrows

    digit_counts={str(d):0 for d in range(10)}
    for term in terms:
        for ch in str(abs(term)):
            digit_counts[ch]+=1

    negative_term_count=sum(1 for term in terms if term<0)

    return {
        "term_count":len(terms),
        "digit_lengths":[len(str(abs(term))) for term in terms],
        "negative_term_count":negative_term_count,
        "negative_ratio_percent":100*negative_term_count/len(terms) if terms else 0,
        "running_totals":running_totals,
        "negative_steps":negative_steps,
        "ever_negative":negative_steps>0,
        "negative_crossings":negative_crossings,
        "final_total":running_total,
        "carry_count":carry_count,
        "borrow_count":borrow_count,
        "carry_borrow_total":carry_count+borrow_count,
        "digit_counts":digit_counts,
    }


#==============================
# 玉の動きで数える指標(12月20日。12月22日から、作成結果の表と、マイナス算の繰り上がりの回数に使う)
#==============================
#
# 上の桁から1桁ずつ玉を動かす様子を再現して、操作の種類を数える。
# 1つの数の1桁ぶん(0の桁は動かさないので数えない)を「1回の操作」とし、次のどれか1つに分ける。
#   direct  直接(玉を入れる・払うだけ)
#   five    5の操作(5の合成・分解だけ)            例: 3+4、7−3
#   ten     10の操作(10の補数だけ)                例: 7+5、12−5
#   combo   合わせ技(5と10の両方)                 例: 6+7、12−7
# 繰り上がり・繰り下がりが隣の桁へ伝わって起きる玉の動き(45+5の十の位の4+1、
# 9999+1の十〜千の位)は、別の操作に数えず、もとの操作の一部とする。
#
# 連続の数え方:
#   burst(一気に連続) 1回の操作で、繰り上がり・繰り下がりが何桁先まで伝わったか。
#                      9999+1・10000−1・12345+7655 は 4、99+1 は 2。2以上だけを数える
#   seq(順次連続)     隣り合う桁で、10か合わせ技の操作が続いた長さ。
#                      5555+5555・12345−3456 は 4。0の桁・直接・5の操作で切れる。2以上だけを数える
# 5の操作は1つの桁の中で終わるので、連続には数えない(12月20日、ユーザーの判断)。
#
# 足す(繰り上がり)と引く(繰り下がり)は別々に数える。1つ目の項は玉を置くだけなので数えない。
#
# マイナスになるとき(マイナス算): 引く数のいちばん上の、1つ上の位から1を借りる。
# マイナスの間の玉は、借りた1を含む補数の形のまま動かし、その動きを数える。
#   例: 320−1500 は、1万の位から1を借りて 8820(=−1180)になる
# マイナスの間に、合計の大きさが借りた位を超える引き算をすると、借りる位を上へ伸ばす(9を足す)。
# その回数を extensions に数える(例: −1180−9000 は、10万の位から借り直して 89820 にする)。
# マイナスの間に、借りた位より大きな数を足してプラスに戻るときは、最後に借りた1を返す
# (借りた位から1を払う)。この操作は「引く」に数える。


def classify_rod_add(value,digit):
    """玉がvalueの桁にdigitを入れたときの、(新しい値, 繰り上がり(0か1), 操作の種類)"""
    if value+digit<=9:
        #5の合成: 1玉だけでは足りず、5玉を入れて1玉を払う(3+4、4+1など)
        return value+digit,0,("five" if value%5+digit%5>=5 else "direct")
    complement=10-digit
    #10の補数: complementを払って、上の桁に1を入れる。払うときに5玉を崩すなら合わせ技(6+7など)
    return value+digit-10,1,("combo" if value%5<complement%5 else "ten")


def classify_rod_subtract(value,digit):
    """玉がvalueの桁からdigitを払ったときの、(新しい値, 繰り下がり(0か1), 操作の種類)"""
    if value>=digit:
        #5の分解: 1玉だけでは払えず、5玉を払って1玉を入れる(7−3など)
        return value-digit,0,("five" if value%5<digit%5 else "direct")
    complement=10-digit
    #10の補数: 上の桁から1を借りて、complementを入れる。入れるときに5玉を使うなら合わせ技(12−7など)
    return value-digit+10,1,("combo" if value%5+complement%5>=5 else "ten")


def _empty_bead_counts():
    return {"ten":0,"five":0,"combo":0,"seq":{},"burst":{}}


def _count_run(histogram,length):
    if length>=2:
        histogram[str(length)]=histogram.get(str(length),0)+1


class _Abacus:
    """玉の状態。rods[i]が10のi乗の位の数。debtは、マイナスの間に1を借りている位(なければNone)"""

    def __init__(self,first_term):
        self.rods=[0]*24
        self.debt=None
        self.extensions=0
        if first_term>=0:
            self.place(first_term)
        else:
            #1つ目の項から引く(マイナス算で先頭を引き算にしたとき): 補数をそのまま置く
            width=len(str(-first_term))
            self.place(10**width+first_term)
            self.debt=width

    def place(self,number):
        for index,ch in enumerate(str(number)[::-1]):
            self._ensure(index)
            self.rods[index]=int(ch)

    def _ensure(self,index):
        while len(self.rods)<=index+2:
            self.rods.append(0)

    def _carry_from(self,index):
        """index-1の桁から上へ繰り上がる。伝わった桁数(1から)を返す"""
        length=1
        while True:
            self._ensure(index)
            if self.debt==index:
                #マイナスの間に、借りた位まで繰り上がった: 借りた1を返して終わる
                self.debt=None
                return length
            if self.rods[index]==9:
                self.rods[index]=0
                index+=1
                length+=1
                continue
            self.rods[index]+=1
            return length

    def _borrow_from(self,index):
        """index-1の桁が、上から1を借りる。伝わった桁数(1から)を返す"""
        length=1
        while True:
            self._ensure(index)
            if self.rods[index]==0:
                if self.debt==index:
                    #借りている位からさらに借りる: 借りる位を1つ上へ伸ばす
                    self.rods[index]=9
                    self.debt=index+1
                    self.extensions+=1
                    self.rods[index]-=1
                    return length
                self.rods[index]=9
                index+=1
                length+=1
                continue
            self.rods[index]-=1
            return length

    def apply_digit(self,index,digit,subtract):
        """1桁ぶんの操作。(操作の種類, 一気に伝わった桁数(繰り上がり・繰り下がりがなければ0))"""
        self._ensure(index)
        if subtract:
            new_value,moved,kind=classify_rod_subtract(self.rods[index],digit)
        else:
            new_value,moved,kind=classify_rod_add(self.rods[index],digit)
        self.rods[index]=new_value
        if not moved:
            return kind,0
        length=self._borrow_from(index+1) if subtract else self._carry_from(index+1)
        return kind,length


def analyze_bead_moves(terms):
    """玉の動きで数える指標(上の説明を参照)。termsは符号付きの項のリスト。

    戻り値: {"add": 足す(繰り上がり)の数, "sub": 引く(繰り下がり)の数, "extensions": 補数を伸ばした回数}
    add・subは {"ten","five","combo": 回数, "seq","burst": {長さ(文字): 回数}}"""
    return simulate_abacus(terms)[0]


def measure_problem(terms):
    """記録に残す指標。analyze_problem()に、連続の長さ(足す・引くのうち、いちばん長いもの。なければ0)を足す。
        longest_seq    順次連続(画面では「連続」)の最長
        longest_burst  一気に連続(画面では「一括」)の最長"""
    moves=analyze_bead_moves(terms)
    metrics=analyze_problem(terms)
    for key,kind in (("longest_seq","seq"),("longest_burst","burst")):
        metrics[key]=max((int(length) for side in ("add","sub") for length in moves[side][kind]),default=0)
    return metrics


@functools.lru_cache(maxsize=20000)
def _measure_cached(terms):
    return measure_problem(terms)


def current_metrics(item):
    """記録の1問(item)の指標。いまの数え方で測ったもの(longest_seqがある)なら、保存した値をそのまま使う。
    12月22日より前の記録は、繰り上がりの数え方が違い、連続の長さもないので、項から測り直す
    (一覧を出すたびに測らないよう、結果を覚えておく)。測れない異常なデータなら、保存した値を返す。"""
    metrics=item.get("metrics") or {}
    if "longest_seq" in metrics:
        return metrics
    try:
        return _measure_cached(tuple(item["terms"]))
    except (TypeError,ValueError,KeyError):
        return metrics


def simulate_abacus(terms):
    """analyze_bead_moves()の本体。(指標, 最後の玉の状態)を返す(玉の状態は確かめ用)"""
    result={"add":_empty_bead_counts(),"sub":_empty_bead_counts(),"extensions":0}
    if not terms:
        return result,None
    abacus=_Abacus(terms[0])
    total=terms[0]
    for term in terms[1:]:
        if term==0:
            continue
        subtract=term<0
        counts=result["sub" if subtract else "add"]
        new_total=total+term
        digits=str(abs(term))
        width=len(digits)
        if subtract and total>=0 and new_total<0:
            #プラスからマイナスへ: 引く数のいちばん上の、1つ上の位に1を借りる(借りた1を置いてから引く)
            abacus._ensure(width)
            abacus.rods[width]=1
            abacus.debt=None
            crossing_place=width
        else:
            crossing_place=None
        if subtract and abacus.debt is not None and width>abacus.debt:
            #マイナスの間に、借りた位より大きな数を引く: 先に、引く数の1つ上の位まで伸ばす
            for index in range(abacus.debt,width):
                abacus._ensure(index)
                abacus.rods[index]=9
            abacus.debt=width
            abacus.extensions+=1

        run=0
        previous_index=None
        for offset,ch in enumerate(digits):
            index=width-1-offset
            digit=int(ch)
            if digit==0:
                _count_run(counts["seq"],run)
                run=0
                previous_index=None
                continue
            kind,length=abacus.apply_digit(index,digit,subtract)
            if kind in counts:
                counts[kind]+=1
            _count_run(counts["burst"],length)
            if kind in ("ten","combo"):
                run=run+1 if previous_index==index+1 else 1
                previous_index=index
            else:
                _count_run(counts["seq"],run)
                run=0
                previous_index=None
        _count_run(counts["seq"],run)

        if crossing_place is not None:
            abacus.debt=crossing_place
        if not subtract and abacus.debt is not None and new_total>=0:
            #マイナスの間に大きな数を足してプラスに戻った: 借りた1を返す(借りた位から1を払う)
            place=abacus.debt
            abacus.debt=None
            kind,length=abacus.apply_digit(place,1,True)
            back=result["sub"]
            if kind in back:
                back[kind]+=1
            _count_run(back["burst"],length)
        total=new_total
    result["extensions"]=abacus.extensions
    return result,abacus


def abacus_value(abacus):
    """確かめ用: 玉の状態が表す数(借りている1を引いたもの)"""
    shown=sum(value*10**index for index,value in enumerate(abacus.rods))
    return shown-(10**abacus.debt if abacus.debt is not None else 0)


def count_complement_extensions(terms):
    """マイナスの間に、補数を伸ばす(借りる位を上へ伸ばす)引き算の数。
    analyze_bead_moves()の玉の動きを再現せず、合計の推移だけで速く数える(作問の判定用)。
    プラスからマイナスへ変わるとき、引く数がd桁なら10のd乗の位から借りる。
    マイナスの間の引き算で、合計の大きさが借りた位(10のk乗)を超えると、伸ばしが要る
    (ちょうど10のk乗のときは、玉がすべて0の形で表せるので伸ばさない)。"""
    count=0
    total=terms[0] if terms else 0
    place=len(str(-total)) if total<0 else None   #借りている位(10の何乗か)
    for term in terms[1:]:
        new_total=total+term
        if new_total>=0:
            place=None
        elif total>=0:
            place=len(str(-term))
        elif term<0 and -new_total>10**place:
            count+=1
            place=max(place,len(str(-term)))
            while 10**place<-new_total:
                place+=1
        total=new_total
    return count
